import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { buildResponse } from '../shared/response.js';
import { runTrackerMigration } from '../shared/tracker-migration.js';
import { fetchProjectTrackers, fetchMembershipRole } from '../shared/trackers.js';
import {
  getNode,
  addNode,
  updateNode,
  getNeighbors,
  hasMember,
  addEdge,
  deleteNodeWithEdges,
} from '../shared/graph-ddb.js';
import { validateMcpServersJson } from '../shared/mcp-validator.js';
import { normalizeCliModels, parseCliModels } from '../shared/cli-models.js';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

// Synthetic-binding id for legacy projects (issue_integration_enabled='true'
// but no HAS_TRACKER edge). Lets the frontend render the GitHub-issues panel
// against the project's gitRepo without requiring the user to migrate first.
// The trackers lambda special-cases this id on the issue routes.
export const LEGACY_GITHUB_BINDING_ID = 'legacy-github';

const buildLegacyBinding = (project) => ({
  id: LEGACY_GITHUB_BINDING_ID,
  provider: 'github-issues',
  instance: 'public',
  externalProjectKey: project.gitRepo,
  displayName: project.gitRepo,
  createdAt: project.createdAt,
  createdBy: null,
});

// Append a synthetic legacy binding when the project still uses the
// issueIntegrationEnabled boolean and has no real bindings yet. Mutates +
// returns the same project object for terse call sites.
const withLegacyTracker = (project) => {
  if (
    project.issueIntegrationEnabled &&
    project.trackers.length === 0 &&
    project.gitProvider === 'github' &&
    project.gitRepo
  ) {
    project.trackers.push(buildLegacyBinding(project));
  }
  return project;
};

// ---------------------------------------------------------------------------
// Repo helpers
// ---------------------------------------------------------------------------

// Fetch all Repository nodes linked to a project via HAS_REPO edges. The
// Gremlin path applied field defaults + add-time ordering inside the
// traversal; with graph-ddb we read the neighbour nodes and replicate both
// app-side: coalesce defaults per field, then sort by added_at so
// promotion-after-delete and any "first repo" fallback are deterministic.
const fetchRepos = async (projectId) => {
  const { nodes } = await getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_REPO',
  });
  const repos = nodes
    .filter((n) => n.label === 'Repository')
    .map((n) => ({
      url: n.url,
      provider: n.provider || 'github',
      role: n.role || 'unknown',
      detectedStack: n.detected_stack || '',
      addedAt: n.added_at || '',
    }));
  // Stable ordering by add time (empty added_at sorts first, matching the
  // Gremlin coalesce-to-'' ordering). Tie-break on url for determinism.
  repos.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.url.localeCompare(b.url));
  return repos;
};

// Backward-compat: derive the legacy `gitRepo` field from the repos list.
const derivePrimaryRepo = (repos, legacyGitRepo) => {
  if (repos.length === 0) return legacyGitRepo || '';
  const primary = repos.find((r) => r.role === 'primary') || repos[0];
  return primary.url;
};

// Resolve the Repository node id for a given url within a project. `role`
// lives on the Repository node (not the HAS_REPO edge), so role mutations go
// through updateNode and we need the node id. Returns null when not found.
const findRepoIdByUrl = async (projectId, url) => {
  const { nodes } = await getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_REPO',
  });
  const match = nodes.find((n) => n.label === 'Repository' && n.url === url);
  return match ? match.id : null;
};

// Reconcile repo role labels so exactly one repo carries `primary`. The
// matching repo is promoted; any stale `primary` is demoted to `secondary`;
// other roles are left untouched. Callers that already hold the repo list can
// pass it in to avoid a redundant fetch.
const syncPrimaryRepo = async (projectId, primaryUrl, preloadedRepos) => {
  const repos = preloadedRepos ?? (await fetchRepos(projectId));

  // Guard: if primaryUrl matches no repo, don't blindly demote the existing
  // primary (that would leave the project with zero primaries).
  if (!repos.some((repo) => repo.url === primaryUrl)) return;

  for (const repo of repos) {
    const nextRole =
      repo.url === primaryUrl ? 'primary' : repo.role === 'primary' ? 'secondary' : repo.role;
    if (nextRole === repo.role) continue;

    const repoId = await findRepoIdByUrl(projectId, repo.url);
    if (repoId) {
      await updateNode({ label: 'Repository', id: repoId, properties: { role: nextRole } });
    }
  }
};

// Validates owner/repo format. GitHub allows alphanumeric, hyphens,
// underscores, and dots; max 39 chars for owner and 100 for repo.
// Used for the multi-repo `repos[]` API — these are real clone targets.
const REPO_URL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

// The legacy `gitRepo` field is historically a freeform string (bare names,
// SSH URLs). We can't tighten it to owner/repo without breaking that contract,
// but it still gets interpolated into `git clone "https://.../${url}.git"` in
// the pool-worker. The shell/traversal-safe guard lives in shared/ so it can't
// drift from the agents lambda's read-path copy (esbuild bundles ../shared).
const { isSafeRepo } = require('../shared/repo-validation');

// Canonical repository role + provider vocabularies. Keep in sync with
// `RepoRole` and `ProjectRepo.provider` in frontend/src/services/projects.ts.
const ALLOWED_REPO_ROLES = new Set([
  'primary',
  'secondary',
  'frontend',
  'backend',
  'api',
  'infra',
  'shared',
  'docs',
  'unknown',
]);
const ALLOWED_PROVIDERS = new Set(['github', 'gitlab']);

// Validate a single repo input's role/provider against the canonical
// vocabularies. Returns an error string when invalid, or null when valid.
// Shared by POST /projects/:id/repos and POST /projects so the two paths can't
// drift. `url` validation differs per caller, so it's intentionally excluded.
const validateRepoRoleAndProvider = ({ role, provider }) => {
  if (role && !ALLOWED_REPO_ROLES.has(role)) {
    return `Invalid role "${role}". Allowed: ${[...ALLOWED_REPO_ROLES].join(', ')}`;
  }
  if (provider && !ALLOWED_PROVIDERS.has(provider)) {
    return `Invalid provider "${provider}". Allowed: ${[...ALLOWED_PROVIDERS].join(', ')}`;
  }
  return null;
};

// Auto-detect role from repo URL patterns (lightweight heuristic).
const guessRole = (url) => {
  const lower = (url || '').toLowerCase();
  if (/front|ui|web|app|client|dashboard/.test(lower)) return 'frontend';
  if (/back|api|server|service|lambda/.test(lower)) return 'backend';
  if (/infra|terraform|cdk|deploy|devops|platform/.test(lower)) return 'infra';
  if (/shared|common|lib|util|pkg/.test(lower)) return 'shared';
  if (/doc|wiki|guide/.test(lower)) return 'docs';
  return 'unknown';
};

// Ensure a HAS_REPO edge + Repository node exists for a legacy git_repo value.
// Called lazily on read — idempotent.
const ensureLegacyRepoMigrated = async (projectId, legacyGitRepo) => {
  if (!legacyGitRepo) return;
  // Defense-in-depth: this is the final gate before a value becomes a cloneable
  // Repository node (and flows into the pool-worker's git clone execSync).
  // Legacy git_repo is freeform, so we only enforce shell-safety here (not strict
  // owner/repo). Skip (don't throw) on a dangerous value — this runs on read paths
  // and must not break GETs of old projects.
  if (!isSafeRepo(legacyGitRepo)) {
    console.error(
      `[projects] Skipping migration of unsafe git_repo value for ${projectId}: ${JSON.stringify(legacyGitRepo)}`,
    );
    return;
  }
  const existing = await fetchRepos(projectId);
  if (existing.some((r) => r.url === legacyGitRepo)) return;

  const repoId = `repo-${randomUUID()}`;
  await addNode({
    scope: { projectId },
    label: 'Repository',
    id: repoId,
    properties: {
      url: legacyGitRepo,
      provider: 'github',
      role: 'primary',
      detected_stack: '',
      added_at: new Date().toISOString(),
    },
  });
  await addEdge({
    scope: { projectId },
    edgeLabel: 'HAS_REPO',
    from: { label: 'Project', id: projectId },
    to: { label: 'Repository', id: repoId },
  });
};

// ---------------------------------------------------------------------------
// Quick detection — lightweight tech stack detection via GitHub API
// ---------------------------------------------------------------------------

const CONFIG_SIGNATURES = {
  'package.json': { lang: 'JavaScript', parse: detectNodeStack },
  'tsconfig.json': { lang: 'TypeScript', parse: null },
  'go.mod': { lang: 'Go', parse: detectGoStack },
  'Cargo.toml': { lang: 'Rust', parse: null },
  'pyproject.toml': { lang: 'Python', parse: detectPythonStack },
  'requirements.txt': { lang: 'Python', parse: null },
  'pom.xml': { lang: 'Java', parse: null },
  'build.gradle': { lang: 'Java', parse: null },
  'build.gradle.kts': { lang: 'Kotlin', parse: null },
  Gemfile: { lang: 'Ruby', parse: null },
  'mix.exs': { lang: 'Elixir', parse: null },
  'composer.json': { lang: 'PHP', parse: null },
  Dockerfile: { lang: null, parse: null },
  'docker-compose.yml': { lang: null, parse: null },
  terraform: { lang: null, parse: null, type: 'dir', framework: 'Terraform' },
  'cdk.json': { lang: null, parse: null, framework: 'AWS CDK' },
  'serverless.yml': { lang: null, parse: null, framework: 'Serverless Framework' },
  'sam.json': { lang: null, parse: null, framework: 'AWS SAM' },
  'template.yaml': { lang: null, parse: null, framework: 'AWS SAM' },
};

function detectNodeStack(content) {
  try {
    const pkg = JSON.parse(content);
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    const frameworks = [];
    if (allDeps['next']) frameworks.push('Next.js');
    if (allDeps['react']) frameworks.push('React');
    if (allDeps['vue']) frameworks.push('Vue');
    if (allDeps['svelte']) frameworks.push('Svelte');
    if (allDeps['@angular/core']) frameworks.push('Angular');
    if (allDeps['express']) frameworks.push('Express');
    if (allDeps['fastify']) frameworks.push('Fastify');
    if (allDeps['hono']) frameworks.push('Hono');
    if (allDeps['nestjs'] || allDeps['@nestjs/core']) frameworks.push('NestJS');
    if (allDeps['aws-cdk-lib']) frameworks.push('AWS CDK');
    const hasTS = !!allDeps['typescript'];
    return { frameworks, hasTS };
  } catch {
    return { frameworks: [], hasTS: false };
  }
}

function detectGoStack(content) {
  const frameworks = [];
  if (/github\.com\/gin-gonic\/gin/.test(content)) frameworks.push('Gin');
  if (/github\.com\/gofiber\/fiber/.test(content)) frameworks.push('Fiber');
  if (/github\.com\/labstack\/echo/.test(content)) frameworks.push('Echo');
  if (/github\.com\/gorilla\/mux/.test(content)) frameworks.push('Gorilla');
  return { frameworks };
}

function detectPythonStack(content) {
  const frameworks = [];
  if (/fastapi/i.test(content)) frameworks.push('FastAPI');
  if (/django/i.test(content)) frameworks.push('Django');
  if (/flask/i.test(content)) frameworks.push('Flask');
  if (/streamlit/i.test(content)) frameworks.push('Streamlit');
  if (/aws-cdk/i.test(content)) frameworks.push('AWS CDK');
  return { frameworks };
}

function detectRoleFromContents(fileNames, dirNames, frameworks) {
  const fwSet = new Set(frameworks.map((f) => f.toLowerCase()));
  if (
    fwSet.has('next.js') ||
    fwSet.has('react') ||
    fwSet.has('vue') ||
    fwSet.has('svelte') ||
    fwSet.has('angular')
  )
    return 'frontend';
  if (
    fwSet.has('terraform') ||
    fwSet.has('aws cdk') ||
    fwSet.has('aws sam') ||
    fwSet.has('serverless framework')
  )
    return 'infra';
  if (
    fwSet.has('express') ||
    fwSet.has('fastify') ||
    fwSet.has('nestjs') ||
    fwSet.has('fastapi') ||
    fwSet.has('django') ||
    fwSet.has('flask') ||
    fwSet.has('gin')
  )
    return 'backend';
  if (dirNames.has('src') && fileNames.has('index.html')) return 'frontend';
  if (fileNames.has('Dockerfile') && (fileNames.has('go.mod') || fileNames.has('pom.xml')))
    return 'backend';
  return null;
}

const getUserGitToken = async (userId) => {
  if (!userId || !process.env.GIT_CONNECTIONS_TABLE) return null;
  try {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: process.env.GIT_CONNECTIONS_TABLE,
        Key: { userId },
      }),
    );
    return Item?.accessToken || null;
  } catch {
    return null;
  }
};

const ghFetch = async (url, token) => {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) return null;
  return res.json();
};

async function detectRepoStack(repoUrl, token) {
  const [owner, repo] = (repoUrl || '').split('/');
  if (!owner || !repo || !token) {
    return { languages: [], frameworks: [], role: guessRole(repoUrl), summary: '' };
  }

  const contents = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/contents`, token);
  if (!Array.isArray(contents)) {
    return { languages: [], frameworks: [], role: guessRole(repoUrl), summary: '' };
  }

  const fileNames = new Set(contents.map((f) => f.name));
  const dirNames = new Set(contents.filter((f) => f.type === 'dir').map((f) => f.name));
  const languages = new Set();
  const frameworks = new Set();

  for (const [name, sig] of Object.entries(CONFIG_SIGNATURES)) {
    const found = sig.type === 'dir' ? dirNames.has(name) : fileNames.has(name);
    if (!found) continue;
    if (sig.lang) languages.add(sig.lang);
    if (sig.framework) frameworks.add(sig.framework);

    if (sig.parse && !sig.type) {
      const fileContent = await ghFetch(
        `https://api.github.com/repos/${owner}/${repo}/contents/${name}`,
        token,
      );
      if (fileContent?.content) {
        try {
          const decoded = Buffer.from(fileContent.content, 'base64').toString('utf8');
          const result = sig.parse(decoded);
          if (result.frameworks) result.frameworks.forEach((f) => frameworks.add(f));
          if (result.hasTS) languages.add('TypeScript');
        } catch {
          /* parse failure is non-fatal */
        }
      }
    }
  }

  const langArr = [...languages];
  const fwArr = [...frameworks];
  const role = detectRoleFromContents(fileNames, dirNames, fwArr) || guessRole(repoUrl);
  const parts = [...fwArr];
  if (langArr.length > 0 && fwArr.length === 0) parts.push(...langArr);
  else if (langArr.includes('TypeScript')) parts.push('TypeScript');
  const summary = parts.join(' + ');

  return { languages: langArr, frameworks: fwArr, role, summary };
}

// ---------------------------------------------------------------------------
// Route: /projects/{projectId}/repos
// ---------------------------------------------------------------------------

const handleReposRoute = async (response, event, projectId, userId) => {
  const { httpMethod } = event;

  // Membership check — all repo routes require project membership
  const isMember = await hasMember({ projectId, userId });
  if (!isMember) return response(403, { error: 'Access denied' });

  if (httpMethod === 'DELETE') {
    const role = await fetchMembershipRole(projectId, userId);
    if (role !== 'owner' && role !== 'admin') {
      return response(403, { error: 'Only project owners and admins can remove repositories' });
    }

    const repoUrl = event.queryStringParameters?.url;
    if (!repoUrl) return response(400, { error: 'url query parameter is required' });
    const decoded = decodeURIComponent(repoUrl);

    const existingRepos = await fetchRepos(projectId);
    const targetRepo = existingRepos.find((repo) => repo.url === decoded);
    if (!targetRepo) {
      return response(404, { error: 'Repository not found on this project' });
    }

    // Per-project ownership: the Repository node belongs to this project, so
    // delete it outright along with its incident HAS_REPO edge. No
    // ref-counting — no other project shares this node (see the graph
    // migration doc's "Repositories are per-project owned" decision).
    const repoId = await findRepoIdByUrl(projectId, decoded);
    if (repoId) {
      await deleteNodeWithEdges({ label: 'Repository', id: repoId });
    }

    if (targetRepo.role === 'primary') {
      const remainingRepos = await fetchRepos(projectId);
      const nextPrimaryUrl = remainingRepos[0]?.url || '';
      if (nextPrimaryUrl) {
        // Reuse the list we just fetched to avoid a redundant round-trip.
        await syncPrimaryRepo(projectId, nextPrimaryUrl, remainingRepos);
      }
      await updateNode({
        label: 'Project',
        id: projectId,
        properties: { git_repo: nextPrimaryUrl },
      });
    }

    return response(200, { removed: decoded });
  }

  // GET /projects/{projectId}/repos
  if (httpMethod === 'GET') {
    const project = await getNode({ label: 'Project', id: projectId });
    const legacyGitRepo = project?.git_repo || '';
    await ensureLegacyRepoMigrated(projectId, legacyGitRepo);
    const repos = await fetchRepos(projectId);
    return response(200, repos);
  }

  // POST /projects/{projectId}/repos
  if (httpMethod === 'POST') {
    const role = await fetchMembershipRole(projectId, userId);
    if (role !== 'owner' && role !== 'admin') {
      return response(403, { error: 'Only project owners and admins can add repositories' });
    }

    const data = JSON.parse(event.body || '{}');
    if (!data.url) return response(400, { error: 'url is required' });
    if (!REPO_URL_PATTERN.test(data.url)) {
      return response(400, { error: 'url must be in owner/repo format' });
    }
    const repoInputError = validateRepoRoleAndProvider(data);
    if (repoInputError) return response(400, { error: repoInputError });

    // Check for duplicates
    const existing = await fetchRepos(projectId);
    if (existing.some((r) => r.url === data.url)) {
      return response(409, { error: 'Repository already added to this project' });
    }

    // Run quick detection (non-blocking — failures are non-fatal)
    const token = await getUserGitToken(userId);
    let detection = { languages: [], frameworks: [], role: guessRole(data.url), summary: '' };
    if (token) {
      try {
        detection = await detectRepoStack(data.url, token);
      } catch (e) {
        console.error('Quick detection failed:', e.message);
      }
    }

    const newRepoId = `repo-${randomUUID()}`;
    const addedAt = new Date().toISOString();
    const repoRole = data.role || detection.role || 'unknown';
    const provider = data.provider || 'github';
    const detectedStack = data.detectedStack || detection.summary || '';

    await addNode({
      scope: { projectId },
      label: 'Repository',
      id: newRepoId,
      properties: {
        url: data.url,
        provider,
        role: repoRole,
        detected_stack: detectedStack,
        added_at: addedAt,
      },
    });
    await addEdge({
      scope: { projectId },
      edgeLabel: 'HAS_REPO',
      from: { label: 'Project', id: projectId },
      to: { label: 'Repository', id: newRepoId },
    });

    // Reconcile role labels and the legacy git_repo field. When the new repo is
    // primary, demote any previous primary so only one remains.
    const allRepos = await fetchRepos(projectId);
    let primaryUrl;
    if (repoRole === 'primary') {
      await syncPrimaryRepo(projectId, data.url, allRepos);
      primaryUrl = data.url;
    } else {
      primaryUrl = derivePrimaryRepo(allRepos, '');
    }
    await updateNode({ label: 'Project', id: projectId, properties: { git_repo: primaryUrl } });

    return response(201, { url: data.url, provider, role: repoRole, detectedStack, addedAt });
  }

  return response(405, { error: 'Method not allowed' });
};

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export const handler = async (event) => {
  const response = buildResponse(event);
  console.log(
    'Request:',
    JSON.stringify({
      httpMethod: event.httpMethod,
      path: event.path,
      pathParameters: event.pathParameters,
    }),
  );

  // Handle OPTIONS for CORS
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  try {
    const { httpMethod, pathParameters, body, path } = event;
    const projectId = pathParameters?.projectId;
    const userId = event.requestContext?.authorizer?.claims?.sub;
    const userEmail = event.requestContext?.authorizer?.claims?.email || '';
    const isMigrateTracker = httpMethod === 'POST' && path?.endsWith('/migrate-tracker');
    const isAdminMigrationStatus =
      httpMethod === 'GET' && path?.endsWith('/admin/tracker-migration/status');
    const isAdminMigrationRun = httpMethod === 'POST' && path?.endsWith('/admin/tracker-migration');

    // POST /projects/{projectId}/migrate-tracker — owner/admin only.
    // Backfills the tracker_* fields on this project's sprints + creates a
    // synthetic HAS_TRACKER edge if the project still uses the legacy
    // issue_integration_enabled boolean. Idempotent. See parent issue #194.
    if (isMigrateTracker) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const role = await fetchMembershipRole(projectId, userId);
      if (!role) return response(403, { error: 'Access denied' });
      if (role !== 'owner' && role !== 'admin') {
        return response(403, { error: 'Only project owners and admins can migrate trackers' });
      }
      let dryRun = false;
      if (body) {
        try {
          dryRun = Boolean(JSON.parse(body)?.dryRun);
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
      }
      const result = await runTrackerMigration({ projectId, dryRun });
      return response(200, result);
    }

    // GET /admin/tracker-migration/status — operator-facing whole-graph
    // count of projects + sprints still on the legacy tracker shape. Drives
    // the Admin page's "Tracker Migration" card. Implemented as a dry-run
    // of the same shared core that the per-project endpoint and the bulk
    // CLI lambda use, so the three paths cannot drift. See parent issue
    // #194 phase #198. Authenticated-only — matches the existing posture
    // for admin-config endpoints in this repo (see `/agents/settings` and
    // `/trackers/providers/{p}/oauth-config`); tightening admin gating is
    // a separate, repo-wide hardening pass.
    if (isAdminMigrationStatus) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const result = await runTrackerMigration({ dryRun: true });
      return response(200, result);
    }

    // POST /admin/tracker-migration — operator-facing bulk migration
    // trigger. Same effect as `aws lambda invoke ... migrate-tracker-fields`,
    // exposed through the API so operators don't need shell access. Body
    // `{ dryRun?: boolean }`. Idempotent.
    if (isAdminMigrationRun) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      let dryRun = false;
      if (body) {
        try {
          dryRun = Boolean(JSON.parse(body)?.dryRun);
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
      }
      const result = await runTrackerMigration({ dryRun });
      return response(200, result);
    }

    // ---------------------------------------------------------------------------
    // Sub-resource routing: /projects/{projectId}/mcp-servers
    //                       /projects/{projectId}/steering-docs
    // Detected by examining event.path since each sub-resource has its own
    // API Gateway resource that maps to this Lambda.
    // ---------------------------------------------------------------------------
    const requestPath = event.path || '';
    if (projectId && requestPath.endsWith('/mcp-servers')) {
      return await handleProjectMcpServers(response, httpMethod, projectId, userId, body);
    }
    if (projectId && requestPath.endsWith('/steering-docs')) {
      return await handleProjectSteeringDocs(response, httpMethod, projectId, userId, body);
    }

    // Route: /projects/{projectId}/repos
    if (projectId && /\/repos(\/|$)/.test(requestPath)) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      return await handleReposRoute(response, event, projectId, userId);
    }

    switch (httpMethod) {
      case 'GET':
        if (projectId) {
          // Single project lookup - verify user is a member and return their
          // role. The Gremlin path folded role + project valueMap + trackers
          // into one traversal; with graph-ddb we compose the equivalent
          // explicit reads: membership role, the Project node, its trackers,
          // and its repos.
          if (!userId) return response(401, { error: 'Unauthorized' });

          const role = await fetchMembershipRole(projectId, userId);
          if (!role) return response(403, { error: 'Access denied' });

          const v = await getNode({ label: 'Project', id: projectId });
          if (!v) return response(403, { error: 'Access denied' });
          const legacyGitRepo = v.git_repo || '';

          // Lazy migration: ensure legacy git_repo has a corresponding Repository node.
          await ensureLegacyRepoMigrated(projectId, legacyGitRepo);
          const [trackers, repos] = await Promise.all([
            fetchProjectTrackers(projectId),
            fetchRepos(projectId),
          ]);
          const project = {
            id: v.id || projectId,
            name: v.name || '',
            gitProvider: v.git_provider || 'github',
            gitRepo: derivePrimaryRepo(repos, legacyGitRepo),
            agentCli: v.agent_cli || 'kiro',
            cliModels: parseCliModels(v.cli_models),
            issueIntegrationEnabled: v.issue_integration_enabled === 'true',
            createdAt: v.created_at || new Date().toISOString(),
            userRole: role,
            trackers,
            repos,
          };
          return response(200, withLegacyTracker(project));
        }

        // List projects - only return projects where the current user is a
        // member. Resolved via the reverse HAS_MEMBER edges off the User node.
        // The Gremlin path folded trackers into the same traversal; here each
        // project's trackers + repos are fetched per-project, parallelized with
        // Promise.allSettled so one slow/failing project can't 500 the list and
        // the fan-out runs concurrently (matching the migrated list endpoints).
        if (!userId) return response(401, { error: 'Unauthorized' });

        const { nodes: memberProjects, edges: memberEdges } = await getNeighbors({
          label: 'User',
          id: userId,
          direction: 'in',
          edgeLabel: 'HAS_MEMBER',
        });
        const projectNodes = memberProjects.filter((n) => n.label === 'Project');
        const settled = await Promise.allSettled(
          projectNodes.map(async (v) => {
            const pid = v.id;
            const edge = memberEdges.find((e) => e.fromId === pid && e.toId === userId);
            const role = edge?.role || 'member';
            const legacyGitRepo = v.git_repo || '';

            await ensureLegacyRepoMigrated(pid, legacyGitRepo);
            const [trackers, repos] = await Promise.all([
              fetchProjectTrackers(pid),
              fetchRepos(pid),
            ]);

            return withLegacyTracker({
              id: pid,
              name: v.name || '',
              gitProvider: v.git_provider || 'github',
              gitRepo: derivePrimaryRepo(repos, legacyGitRepo),
              agentCli: v.agent_cli || 'kiro',
              cliModels: parseCliModels(v.cli_models),
              issueIntegrationEnabled: v.issue_integration_enabled === 'true',
              createdAt: v.created_at || new Date().toISOString(),
              userRole: role,
              trackers,
              repos,
            });
          }),
        );
        // Don't let one project's enrichment failure 500 the whole list.
        const failed = settled.filter((r) => r.status === 'rejected');
        if (failed.length > 0) {
          console.error(
            `[projects] ${failed.length} project(s) failed to enrich and were omitted:`,
            failed.map((f) => f.reason?.message),
          );
        }
        const projects = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
        return response(200, projects);

      case 'POST': {
        if (!userId) return response(401, { error: 'Unauthorized' });

        const data = JSON.parse(body);
        const id = randomUUID();
        const createdAt = new Date().toISOString();

        // Support both legacy `gitRepo` (string) and new `repos` (array) input.
        // SECURITY: repo urls are interpolated into a shell `git clone` in the
        // pool-worker. The multi-repo `repos[]` entries are real clone targets,
        // so they must be strict owner/repo. The legacy `gitRepo` string stays
        // freeform but must be shell-safe (no injection chars).
        if (data.repos !== undefined && !Array.isArray(data.repos)) {
          return response(400, { error: 'repos must be an array' });
        }
        // Copy so the legacy-fallback push below never mutates the parsed body.
        const inputRepos = [...(data.repos || [])];
        const legacyGitRepo = data.gitRepo || '';

        for (const repo of inputRepos) {
          if (!repo.url || !REPO_URL_PATTERN.test(repo.url)) {
            return response(400, {
              error: `Invalid repository url "${repo.url}". Expected "owner/repo" format.`,
            });
          }
          const repoInputError = validateRepoRoleAndProvider(repo);
          if (repoInputError) return response(400, { error: repoInputError });
        }
        if (legacyGitRepo && !isSafeRepo(legacyGitRepo)) {
          return response(400, { error: `Invalid gitRepo "${legacyGitRepo}".` });
        }

        if (inputRepos.length === 0 && legacyGitRepo) {
          inputRepos.push({
            url: legacyGitRepo,
            provider: data.gitProvider || 'github',
            role: 'primary',
          });
        }

        const primaryUrl = derivePrimaryRepo(inputRepos, '');

        const issueIntegrationEnabled = data.issueIntegrationEnabled === true;
        const cliModelsValidation = normalizeCliModels(data.cliModels);
        if (!cliModelsValidation.valid) {
          return response(400, {
            error: 'Invalid cliModels configuration',
            issues: cliModelsValidation.issues,
          });
        }
        const cliModels = cliModelsValidation.value;

        // Create the project node with creator tracking
        await addNode({
          scope: { projectId: id },
          label: 'Project',
          id,
          properties: {
            name: data.name,
            git_provider: data.gitProvider || 'github',
            git_repo: primaryUrl,
            agent_cli: data.agentCli || 'kiro',
            cli_models: JSON.stringify(cliModels),
            issue_integration_enabled: issueIntegrationEnabled ? 'true' : 'false',
            created_by: userId,
            created_at: createdAt,
          },
        });

        // Create Repository nodes and HAS_REPO edges. Normalize so at most
        // one repo keeps the `primary` role: `primaryUrl` is the canonical
        // primary (first explicit primary, else first repo); any other repo
        // that asked for `primary` is demoted to `secondary`.
        const reposOut = [];
        for (const repo of inputRepos) {
          const repoId = `repo-${randomUUID()}`;
          const addedAt = new Date().toISOString();
          const requestedRole = repo.role || guessRole(repo.url);
          const repoRole =
            requestedRole === 'primary' && repo.url !== primaryUrl ? 'secondary' : requestedRole;
          const provider = repo.provider || data.gitProvider || 'github';

          await addNode({
            scope: { projectId: id },
            label: 'Repository',
            id: repoId,
            properties: {
              url: repo.url,
              provider,
              role: repoRole,
              detected_stack: repo.detectedStack || '',
              added_at: addedAt,
            },
          });
          await addEdge({
            scope: { projectId: id },
            edgeLabel: 'HAS_REPO',
            from: { label: 'Project', id },
            to: { label: 'Repository', id: repoId },
          });

          reposOut.push({
            url: repo.url,
            provider,
            role: repoRole,
            detectedStack: repo.detectedStack || '',
            addedAt,
          });
        }

        // Ensure the User node exists. The User is project-scoped; it lives in
        // this project's partition so the HAS_MEMBER membership check can find
        // it. (A user across multiple projects gets one User node per project
        // partition — acceptable under the per-project scoping model.)
        const userExists = await getNode({ label: 'User', id: userId });
        if (!userExists) {
          await addNode({
            scope: { projectId: id },
            label: 'User',
            id: userId,
            properties: { email: userEmail },
          });
        }

        // Add the creator as project owner
        await addEdge({
          scope: { projectId: id },
          edgeLabel: 'HAS_MEMBER',
          from: { label: 'Project', id },
          to: { label: 'User', id: userId },
          properties: { role: 'owner' },
        });

        return response(201, {
          id,
          name: data.name,
          gitProvider: data.gitProvider || 'github',
          gitRepo: primaryUrl,
          agentCli: data.agentCli || 'kiro',
          cliModels,
          issueIntegrationEnabled,
          createdAt,
          repos: reposOut,
        });
      }

      case 'PUT': {
        if (!userId) return response(401, { error: 'Unauthorized' });

        // Owners and admins can update project settings
        const updaterRole = await fetchMembershipRole(projectId, userId);
        if (!updaterRole) return response(403, { error: 'Access denied' });
        if (updaterRole !== 'owner' && updaterRole !== 'admin') {
          return response(403, { error: 'Only project owners and admins can update settings' });
        }

        const data = JSON.parse(body);
        if (data.name) {
          await updateNode({ label: 'Project', id: projectId, properties: { name: data.name } });
        }
        if (data.gitRepo !== undefined) {
          // SECURITY: same execSync sink as POST. This value also feeds
          // ensureLegacyRepoMigrated/syncPrimaryRepo, which can create a
          // Repository node — so enforce the same strict owner/repo format
          // as POST /repos. A looser value (full URL, extra path segments)
          // passes the shell-safe check but later makes parseOwnerRepo throw
          // inside trigger_pr_creation, bricking PR creation for the project.
          if (data.gitRepo && !REPO_URL_PATTERN.test(data.gitRepo)) {
            return response(400, {
              error: `Invalid gitRepo "${data.gitRepo}": expected "owner/repo".`,
            });
          }
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: { git_repo: data.gitRepo },
          });
          if (data.gitRepo) {
            await ensureLegacyRepoMigrated(projectId, data.gitRepo);
            await syncPrimaryRepo(projectId, data.gitRepo);
          }
        }
        if (data.gitProvider) {
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: { git_provider: data.gitProvider },
          });
        }
        if (data.agentCli) {
          const validClis = ['kiro', 'claude', 'opencode'];
          if (!validClis.includes(data.agentCli)) {
            return response(400, {
              error: `Invalid agentCli value. Must be one of: ${validClis.join(', ')}`,
            });
          }
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: { agent_cli: data.agentCli },
          });
        }
        let normalizedCliModels;
        if (data.cliModels !== undefined) {
          const validation = normalizeCliModels(data.cliModels);
          if (!validation.valid) {
            return response(400, {
              error: 'Invalid cliModels configuration',
              issues: validation.issues,
            });
          }
          normalizedCliModels = validation.value;
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: { cli_models: JSON.stringify(normalizedCliModels) },
          });
        }
        if (data.issueIntegrationEnabled !== undefined) {
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: {
              issue_integration_enabled: data.issueIntegrationEnabled ? 'true' : 'false',
            },
          });
        }
        return response(200, {
          id: projectId,
          ...data,
          ...(normalizedCliModels !== undefined ? { cliModels: normalizedCliModels } : {}),
        });
      }

      case 'DELETE': {
        if (!userId) return response(401, { error: 'Unauthorized' });

        // Only owners can delete projects
        const deleterRole = await fetchMembershipRole(projectId, userId);
        if (deleterRole !== 'owner') {
          return response(403, { error: 'Only project owners can delete projects' });
        }

        // Per-project ownership: this project owns its Repository and
        // TrackerBinding child nodes outright (no cross-project sharing, no
        // ref-counting — see the graph migration doc). Cascade-delete each
        // child with its incident edges, then delete the Project node and its
        // incident edges (HAS_MEMBER, HAS_SPRINT, HAS_REPO, HAS_TRACKER).
        // deleteNodeWithEdges removes both the EOUT and EIN sides, so no edge
        // item is orphaned. Sprint and User nodes are left in place (mirrors
        // the old Gremlin Project.drop(), which dropped the Project vertex and
        // its incident edges but not the connected Sprint/User vertices).
        const { nodes: children } = await getNeighbors({
          label: 'Project',
          id: projectId,
          direction: 'out',
        });
        for (const child of children) {
          if (child.label === 'Repository' || child.label === 'TrackerBinding') {
            await deleteNodeWithEdges({ label: child.label, id: child.id });
          }
        }
        await deleteNodeWithEdges({ label: 'Project', id: projectId });
        return response(204, {});
      }

      default:
        return response(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return response(500, {
      error: 'Internal server error',
      message: err.message,
    });
  }
};

// ---------------------------------------------------------------------------
// Project-level MCP servers: GET/PUT /projects/{projectId}/mcp-servers
// ---------------------------------------------------------------------------

async function handleProjectMcpServers(response, httpMethod, projectId, userId, body) {
  if (!userId) return response(401, { error: 'Unauthorized' });

  // Verify user is a project member
  const isMember = await hasMember({ projectId, userId });
  if (!isMember) return response(403, { error: 'Access denied' });

  if (httpMethod === 'GET') {
    const project = await getNode({ label: 'Project', id: projectId });
    const raw = project?.mcp_servers || '[]';
    return response(200, { mcpServers: raw || '[]' });
  }

  if (httpMethod === 'PUT') {
    // Only owners and admins can update MCP servers
    const role = await fetchMembershipRole(projectId, userId);
    if (!role) return response(403, { error: 'Access denied' });
    if (role !== 'owner' && role !== 'admin') {
      return response(403, { error: 'Only project owners and admins can update MCP servers' });
    }

    const data = JSON.parse(body || '{}');
    const mcpServersJson = data.mcpServers || '[]';
    const validation = validateMcpServersJson(mcpServersJson);
    if (!validation.valid) {
      return response(400, {
        error: 'Invalid MCP servers configuration',
        issues: validation.issues,
      });
    }
    await updateNode({
      label: 'Project',
      id: projectId,
      properties: { mcp_servers: mcpServersJson },
    });
    return response(200, { saved: true });
  }

  return response(405, { error: 'Method not allowed' });
}

// ---------------------------------------------------------------------------
// Project-level steering docs: GET/PUT /projects/{projectId}/steering-docs
// ---------------------------------------------------------------------------

async function handleProjectSteeringDocs(response, httpMethod, projectId, userId, body) {
  if (!userId) return response(401, { error: 'Unauthorized' });

  // Verify user is a project member
  const isMember = await hasMember({ projectId, userId });
  if (!isMember) return response(403, { error: 'Access denied' });

  const artifactsBucket = process.env.ARTIFACTS_BUCKET;
  const region = process.env.AWS_REGION || 'us-east-1';
  const s3 = new S3Client({ region });

  if (httpMethod === 'GET') {
    const project = await getNode({ label: 'Project', id: projectId });
    const raw = project?.steering_docs || '[]';
    let docs = [];
    try {
      docs = JSON.parse(raw || '[]');
    } catch {
      docs = [];
    }

    // Generate presigned download URLs for each doc
    const docsWithUrls = await Promise.all(
      docs.map(async (doc) => {
        if (!doc.s3Key || !artifactsBucket) return doc;
        try {
          const downloadUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
            { expiresIn: 3600 },
          );
          return { ...doc, downloadUrl };
        } catch {
          return doc;
        }
      }),
    );

    return response(200, { steeringDocs: docsWithUrls });
  }

  if (httpMethod === 'PUT') {
    // Only owners and admins can update steering docs
    const role = await fetchMembershipRole(projectId, userId);
    if (!role) return response(403, { error: 'Access denied' });
    if (role !== 'owner' && role !== 'admin') {
      return response(403, { error: 'Only project owners and admins can update steering docs' });
    }

    const data = JSON.parse(body || '{}');
    const incomingDocs = data.steeringDocs || [];

    if (!artifactsBucket) {
      return response(500, { error: 'ARTIFACTS_BUCKET env var not configured' });
    }
    if (incomingDocs.length > 20) {
      return response(400, { error: 'Maximum 20 steering documents per project' });
    }

    // Compute S3 keys and generate presigned upload URLs for new/changed docs
    const uploadUrls = [];
    const savedDocs = [];
    for (const doc of incomingDocs) {
      const filename = doc.filename || '';
      const safeBase = path.basename(filename);
      if (!safeBase || safeBase !== filename || !safeBase.toLowerCase().endsWith('.md')) {
        return response(400, {
          error: `Invalid filename "${filename}". Must end in .md and contain no path separators.`,
        });
      }
      const s3Key = `steering/${projectId}/project--${safeBase}`;
      try {
        const uploadUrl = await getSignedUrl(
          s3,
          new PutObjectCommand({
            Bucket: artifactsBucket,
            Key: s3Key,
            ContentType: 'text/markdown',
          }),
          { expiresIn: 3600 },
        );
        uploadUrls.push({ filename: safeBase, s3Key, uploadUrl });
      } catch (err) {
        console.error(`[projects] Failed to generate presigned URL for ${s3Key}:`, err.message);
      }
      savedDocs.push({ filename: safeBase, s3Key });
    }

    // Persist metadata to the graph store
    const metadataJson = JSON.stringify(savedDocs);
    await updateNode({
      label: 'Project',
      id: projectId,
      properties: { steering_docs: metadataJson },
    });

    return response(200, { saved: true, uploadUrls });
  }

  return response(405, { error: 'Method not allowed' });
}
