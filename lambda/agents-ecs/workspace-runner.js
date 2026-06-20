// Workspace runner — the AgentCore per-job wrapper (Phase B of the
// ECS-to-AgentCore migration).
//
// SECURITY NOTE (for ASH/semgrep reviewers)
// -----------------------------------------------------------------------------
// Like pool-worker.js, this file uses `spawn`, `execSync`, and `path.join` to
// clone per-job git workspaces and to invoke the per-job ACP session
// (acp-client.js). The SAME suppressions that cover pool-worker.js apply (see
// `.ash/ash.yaml`): all child-process arguments come from server-controlled job
// payloads and pre-defined file paths under `/opt/aidlc-rules/` and the
// workspace dir — never from arbitrary user input. The only caller is
// agentcore-server.js, which receives jobs from the authenticated, IAM-scoped
// AgentCore runtime/dispatcher.
// -----------------------------------------------------------------------------
//
// WHY THIS FILE EXISTS (clone/push reuse — Option 2: wrapper, not extraction)
// -----------------------------------------------------------------------------
// Under the ECS pool, pool-worker.js owns the full per-job lifecycle:
//   setupWorkspace(job)  → git clone + steering files + symlinks
//   runAcpSession(job)   → build the phase prompt, spawn acp-client.js
//   push step            → git push of the agent's commits after the session
// The Phase A agentcore-server.js spawns acp-client.js for the SESSION only; it
// does NOT clone or push (its scope note deferred that to Phase B). acp-client.js
// also requires AGENT_PROMPT to be a fully built phase prompt, which the job blob
// does NOT carry (the pool built it in runAcpSession).
//
// We make the AgentCore path functionally complete by running the SAME
// clone → build-prompt → acp-client → push sequence pool-worker uses, in a
// standalone child process that agentcore-server spawns once per job. We chose a
// wrapper over extracting shared functions out of pool-worker.js because
// pool-worker.js is the most safety-critical file in the bundle (a thrown error
// there wastes a whole ECS task), its workspace/push/prompt logic is tightly
// coupled to its module state, and its test suite pins that logic by reading the
// pool-worker.js source text. Keeping pool-worker.js byte-for-byte untouched
// until the Phase E cutover is the lowest-risk choice. The logic below mirrors
// pool-worker.js; Phase E (which deletes pool-worker.js) can reconcile the two.
//
// RESUME IDEMPOTENCY
// -----------------------------------------------------------------------------
// AgentCore session storage at /mnt/workspace persists across invocations of the
// same runtimeSessionId. A RESUME invocation (human answered a question) may find
// the repo ALREADY cloned from the prior run. setupWorkspace() therefore does NOT
// wipe the workspace and skips `git clone` when the repo's `.git` dir already
// exists, fast-forwarding the working branch instead. This makes a resume reuse
// the persisted workspace rather than re-cloning over it. The ECS pool path is
// unaffected — it always starts from an empty /workspace, so the existing-dir
// branch simply never fires there.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
// Shared DynamoDB graph client — vendored next to this file at build time
// (the Dockerfile copies agents-ecs/graph-ddb.js into /opt/acp-client).
const graph = require('./graph-ddb');
const { cleanupMergedTaskBranch } = require('./branch-cleanup');
const { buildConstructionOrchestratorPrompt } = require('./construction-orchestrator-prompt');
const { getDriver } = require('./drivers');

// Workspace root. The AgentCore runtime mounts managed session storage at
// /mnt/workspace; the default preserves the ECS /workspace behavior so this file
// is runnable in either context.
const WORKSPACE_DIR = process.env.AGENT_WORKSPACE_DIR || '/workspace';
const RULES_DIR = '/opt/aidlc-rules';
const ACP_CLIENT_PATH = process.env.ACP_CLIENT_PATH || '/opt/acp-client/acp-client.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});
const region = process.env.AWS_REGION || 'us-east-1';

const env = {
  agentOutputsTable: process.env.AGENT_OUTPUTS_TABLE,
};

// Prevent an unhandled exception/rejection from killing this child before it can
// report status — mirrors pool-worker.js's resilience posture.
process.on('uncaughtException', (err) => {
  console.error('[workspace-runner] UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (reason) => {
  console.error('[workspace-runner] UNHANDLED REJECTION:', reason);
});

// ---------------------------------------------------------------------------
// Status writes (mirror pool-worker.js saveStatus / updateAgentRunStatus)
// ---------------------------------------------------------------------------
async function saveStatus(executionId, agentType, projectId, status) {
  if (!env.agentOutputsTable) return;
  await ddb
    .send(
      new UpdateCommand({
        TableName: env.agentOutputsTable,
        Key: { executionId },
        UpdateExpression:
          'SET agentType = if_not_exists(agentType, :agentType), projectId = if_not_exists(projectId, :projectId), #status = :status, expiresAt = if_not_exists(expiresAt, :expiresAt)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':agentType': agentType,
          ':projectId': projectId,
          ':status': status,
          ':expiresAt': Math.floor(Date.now() / 1000) + 86400,
        },
      }),
    )
    .catch((e) =>
      console.error('[workspace-runner] Failed to write AgentOutputs status:', e.message),
    );
}

// ---------------------------------------------------------------------------
// Per-sprint dispatch-lock release (Phase E of the ECS -> AgentCore migration).
//
// The agent-dispatcher acquires a per-sprint lock (DDB conditional write,
// status='running', PK=sprintId) on the AGENT_LOCK_TABLE before InvokeAgentRuntime,
// and ONLY self-heals via an 8h TTL. The agent must release it on TERMINAL
// completion so the next queued job for the sprint can dispatch immediately.
//
// WHY THIS IS SAFE TO RELEASE UNCONDITIONALLY HERE
// -----------------------------------------------------------------------------
// A run can end two ways — (a) the whole job FINISHED, or (b) the agent PAUSED to
// ask a human a question. Under the current AgentCore image these are NOT two
// different process exits: the `ask_question` MCP tool BLOCKS in-process
// (busy-polls QUESTIONS_TABLE until answered — see mcp-server-graph/index.js),
// so acp-client.js only exits after `session/prompt` resolves (job done → exit 0)
// or rejects (job failed → exit 1). There is no "paused for question" exit path.
// Therefore reaching the end of runJob() is ALWAYS terminal — both 'completed'
// and 'failed' free the sprint — and releasing the lock here cannot strand a
// live conversation. (If the answer-question resume path ever re-invokes a still-
// busy session, agentcore-server's state.busy 409 guard rejects it harmlessly.)
//
// We key the release on job.sprintId (the dispatcher's lock PK) and set
// status='released'. Discussion assists also take the dispatch lock on their
// sprintId, so this releases their lock too. If the process is killed before
// reaching here, the lock self-heals via TTL — an early release would be the
// dangerous failure, so we only ever release at this proven-terminal point.
async function releaseDispatchLock(job) {
  const lockTable = process.env.AGENT_LOCK_TABLE;
  if (!lockTable || !job.sprintId) return;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: lockTable,
        Key: { sprintId: job.sprintId },
        UpdateExpression: 'SET #s = :released, releasedAt = :now',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':released': 'released', ':now': Date.now() },
      }),
    );
    console.log(`[workspace-runner] Released dispatch lock for sprint=${job.sprintId}`);
  } catch (e) {
    // Non-fatal: a missed release self-heals via the lock's 8h TTL.
    console.error('[workspace-runner] Failed to release dispatch lock:', e.message);
  }
}

async function updateAgentRunStatus(job, status) {
  if (!job.sprintId || job.taskId) return; // only top-level agents have AgentRun nodes
  try {
    const matches = await graph.findNodes({
      label: 'AgentRun',
      property: 'execution_id',
      value: job.executionId,
    });
    if (matches.length === 0) return;
    await graph.updateNode({
      label: 'AgentRun',
      id: matches[0].id,
      properties: { status, completed_at: new Date().toISOString() },
    });
  } catch (e) {
    console.error('[workspace-runner] Failed to update AgentRun status:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Steering files (mirror pool-worker.js renderRuleFile / safeRulesDest /
// writeScopedRules / fetchSteeringFiles)
// ---------------------------------------------------------------------------
function renderRuleFile(srcPath, destPath, rulesDirRel) {
  const content = fs
    .readFileSync(srcPath, 'utf8')
    .replace(/\.kiro\/steering\//g, `${rulesDirRel}/`)
    .replace(/\.\.\/(common|inception|construction|operations)\//g, '$1-')
    .replace(/\b(common|inception|construction|operations)\/([\w-]+\.md)/g, '$1-$2');
  fs.writeFileSync(destPath, content, 'utf8');
}

function safeRulesDest(rulesDir, filename, prefix) {
  if (!filename || typeof filename !== 'string') return null;
  const base = path.basename(filename);
  if (!base || base === '.' || base === '..') return null;
  if (!base.toLowerCase().endsWith('.md')) return null;
  const destName = `${prefix}${base}`;
  const dest = path.resolve(rulesDir, destName);
  const root = path.resolve(rulesDir);
  if (dest !== path.join(root, destName)) return null;
  if (!dest.startsWith(root + path.sep)) return null;
  return dest;
}

async function writeScopedRules(rulesDir, projectId, taskId) {
  const artifactsBucket = process.env.ARTIFACTS_BUCKET;
  if (!artifactsBucket || !projectId) return;

  try {
    let projectDocs = [];
    let taskDocs = [];

    const projectNode = await graph.getNode({ label: 'Project', id: projectId });
    const projectRaw = projectNode?.steering_docs;
    if (projectRaw) {
      try {
        projectDocs = JSON.parse(projectRaw);
      } catch {
        console.error('[workspace-runner] Could not parse project steering_docs:', projectRaw);
      }
    }

    if (taskId) {
      const taskNode = await graph.getNode({ label: 'Task', id: taskId });
      const taskRaw = taskNode?.steering_docs;
      if (taskRaw) {
        try {
          taskDocs = JSON.parse(taskRaw);
        } catch {
          console.error('[workspace-runner] Could not parse task steering_docs:', taskRaw);
        }
      }
    }

    const s3 = new S3Client({ region });
    execSync(`mkdir -p "${rulesDir}"`, { stdio: 'ignore' });

    for (const doc of projectDocs) {
      if (!doc.s3Key) continue;
      const filename = doc.filename || path.basename(doc.s3Key);
      const dest = safeRulesDest(rulesDir, filename, 'project--');
      if (!dest) {
        console.warn(
          `[workspace-runner] Skipping project steering doc with unsafe filename: ${filename}`,
        );
        continue;
      }
      try {
        const result = await s3.send(
          new GetObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
        );
        const chunks = [];
        for await (const chunk of result.Body) chunks.push(chunk);
        fs.writeFileSync(dest, Buffer.concat(chunks).toString('utf8'), 'utf8');
        console.log(`[workspace-runner] Wrote project steering rule: ${path.basename(dest)}`);
      } catch (err) {
        console.error(
          `[workspace-runner] Failed to fetch project steering doc ${doc.s3Key}:`,
          err.message,
        );
      }
    }

    for (const doc of taskDocs) {
      if (!doc.s3Key) continue;
      const filename = doc.filename || path.basename(doc.s3Key);
      const dest = safeRulesDest(rulesDir, filename, 'task--');
      if (!dest) {
        console.warn(
          `[workspace-runner] Skipping task steering doc with unsafe filename: ${filename}`,
        );
        continue;
      }
      try {
        const result = await s3.send(
          new GetObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
        );
        const chunks = [];
        for await (const chunk of result.Body) chunks.push(chunk);
        fs.writeFileSync(dest, Buffer.concat(chunks).toString('utf8'), 'utf8');
        console.log(`[workspace-runner] Wrote task steering rule: ${path.basename(dest)}`);
      } catch (err) {
        console.error(
          `[workspace-runner] Failed to fetch task steering doc ${doc.s3Key}:`,
          err.message,
        );
      }
    }
  } catch (err) {
    console.error('[workspace-runner] writeScopedRules failed:', err.message);
  }
}

async function fetchSteeringFiles(phase, agentCli, projectId, taskId) {
  const workspaceDir = WORKSPACE_DIR;
  if (phase === 'construction-orchestrator' || phase === 'bugfix') return;

  const effectivePhase = phase.startsWith('review') ? 'review' : phase;
  const activeDriver = getDriver(agentCli);
  const entryPointPath = activeDriver.getEntryPointPath(workspaceDir);
  const rulesDir = activeDriver.getRulesDir(workspaceDir);

  execSync(`mkdir -p "${path.dirname(entryPointPath)}"`, { stdio: 'ignore' });
  execSync(`mkdir -p "${rulesDir}"`, { stdio: 'ignore' });

  try {
    renderRuleFile(
      `${RULES_DIR}/aws-aidlc-rules/core-workflow.md`,
      entryPointPath,
      path.relative(workspaceDir, rulesDir),
    );
    console.log(`[workspace-runner] Rendered core-workflow.md to ${entryPointPath}`);
  } catch {
    console.error('[workspace-runner] Missing core-workflow.md');
  }

  if (agentCli === 'claude') {
    const claudeShimPath = path.join(workspaceDir, 'CLAUDE.md');
    try {
      fs.writeFileSync(claudeShimPath, '@AGENTS.md\n', 'utf8');
      console.log(`[workspace-runner] Wrote CLAUDE.md shim at ${claudeShimPath}`);
    } catch (err) {
      console.error('[workspace-runner] Failed to write CLAUDE.md shim:', err.message);
    }
  }

  const rulesDirRel = path.relative(workspaceDir, rulesDir);

  const commonDir = `${RULES_DIR}/aws-aidlc-rule-details/common`;
  try {
    for (const f of fs.readdirSync(commonDir).filter((name) => name.endsWith('.md'))) {
      renderRuleFile(path.join(commonDir, f), path.join(rulesDir, `common-${f}`), rulesDirRel);
    }
  } catch {
    console.error('[workspace-runner] Could not copy common rules');
  }

  const phaseDir = effectivePhase === 'review' ? 'operations' : effectivePhase;
  const phasePath = `${RULES_DIR}/aws-aidlc-rule-details/${phaseDir}`;
  try {
    for (const f of fs.readdirSync(phasePath).filter((name) => name.endsWith('.md'))) {
      renderRuleFile(path.join(phasePath, f), path.join(rulesDir, `${phaseDir}-${f}`), rulesDirRel);
    }
  } catch {
    console.error(`[workspace-runner] Could not copy phase rules for ${phaseDir}`);
  }

  await writeScopedRules(rulesDir, projectId, taskId);
}

// ---------------------------------------------------------------------------
// Workspace setup (mirror pool-worker.js setupWorkspace / cloneAndSetupBranch),
// made IDEMPOTENT for AgentCore session-storage resume.
// ---------------------------------------------------------------------------

// True when targetDir already holds a git repo (a prior invocation cloned it onto
// persistent session storage). Used to skip re-cloning on resume.
function repoAlreadyCloned(targetDir) {
  try {
    return fs.existsSync(path.join(targetDir, '.git'));
  } catch {
    return false;
  }
}

async function setupWorkspace(job) {
  execSync(`mkdir -p ${WORKSPACE_DIR}`, { stdio: 'ignore' });

  const repos = job.gitRepos && job.gitRepos.length > 1 ? job.gitRepos : null;
  const isMultiRepo = !!repos;

  if (isMultiRepo) {
    for (const repo of repos) {
      const repoDir = `${WORKSPACE_DIR}/${repo.url}`;
      cloneAndSetupBranch(job, repo.url, repoDir);
    }
  } else if (job.gitRepo) {
    cloneAndSetupBranch(job, job.gitRepo, WORKSPACE_DIR);
  }

  const phase = (job.agentType || 'inception').toLowerCase();
  await fetchSteeringFiles(phase, job.agentCli, job.projectId, job.taskId);

  const activeDriver = getDriver(job.agentCli);
  if (typeof activeDriver.writeProjectConfig === 'function') {
    activeDriver.writeProjectConfig(WORKSPACE_DIR, {
      ...process.env,
      AGENT_MODEL: job.agentModel || '',
    });
  }

  if (isMultiRepo) {
    const steeringDirs = ['.kiro', '.claude', '.opencode'].filter((d) =>
      fs.existsSync(`${WORKSPACE_DIR}/${d}`),
    );
    for (const repo of repos) {
      const repoDir = `${WORKSPACE_DIR}/${repo.url}`;
      for (const dir of steeringDirs) {
        const target = `${repoDir}/${dir}`;
        if (!fs.existsSync(target)) {
          try {
            fs.symlinkSync(`${WORKSPACE_DIR}/${dir}`, target, 'dir');
          } catch {
            execSync(`cp -r "${WORKSPACE_DIR}/${dir}" "${target}"`, { stdio: 'ignore' });
          }
        }
      }
    }
  }
}

// `exec` is injectable (default execSync) so tests can record git commands
// without spawning real git — mirrors branch-cleanup.js's cleanupMergedTaskBranch.
function cloneAndSetupBranch(job, repoUrl, targetDir, exec = execSync) {
  try {
    const auth = job.gitToken ? `x-access-token:${job.gitToken}@` : '';

    // RESUME IDEMPOTENCY: if a prior invocation already cloned this repo onto
    // persistent session storage, do NOT clone over it. Refresh the remote URL
    // (the git token rotates per invocation) and fetch so the working branch can
    // fast-forward; the branch checkout below then reattaches to the right ref.
    if (repoAlreadyCloned(targetDir)) {
      console.log(
        `[workspace-runner] Repo ${repoUrl} already present at ${targetDir} (resume) — skipping clone`,
      );
      try {
        exec(
          `cd "${targetDir}" && git remote set-url origin "https://${auth}github.com/${repoUrl}.git"`,
          { stdio: 'inherit' },
        );
        exec(`cd "${targetDir}" && git fetch origin`, { stdio: 'inherit' });
      } catch (refreshErr) {
        console.error(
          `[workspace-runner] Resume fetch failed for ${repoUrl}: ${refreshErr.message}`,
        );
      }
    } else {
      try {
        exec(`git clone "https://${auth}github.com/${repoUrl}.git" "${targetDir}"`, {
          stdio: 'inherit',
        });
      } catch {
        console.log(
          `[workspace-runner] Clone failed for ${repoUrl} (likely empty repo), initializing...`,
        );
        exec(`mkdir -p "${targetDir}" && git init "${targetDir}"`, { stdio: 'inherit' });
        exec(
          `cd "${targetDir}" && git remote add origin "https://${auth}github.com/${repoUrl}.git"`,
          { stdio: 'inherit' },
        );
      }
    }

    const gitEmail = process.env.GIT_AUTHOR_EMAIL || 'ai-dlc@example.com';
    const gitName = process.env.GIT_AUTHOR_NAME || 'AI-DLC Agent';
    exec(`cd "${targetDir}" && git config user.email "${gitEmail}"`, { stdio: 'inherit' });
    exec(`cd "${targetDir}" && git config user.name "${gitName}"`, { stdio: 'inherit' });

    const needsBranch = [
      'construction',
      'construction-orchestrator',
      'review-blind',
      'review-full',
      'review-modify',
      'bugfix',
    ].includes(job.agentType);
    if (needsBranch && job.branch) {
      try {
        const hasCommits =
          exec(`cd "${targetDir}" && git rev-parse HEAD 2>/dev/null || echo "no"`, {
            encoding: 'utf8',
          }).trim() !== 'no';

        if (!hasCommits) {
          const defaultBranch = 'main';
          exec(`cd "${targetDir}" && git checkout -b ${defaultBranch}`, { stdio: 'inherit' });
          exec(`cd "${targetDir}" && echo "# ${repoUrl}" > README.md`, { stdio: 'inherit' });
          exec(`cd "${targetDir}" && git add README.md`, { stdio: 'inherit' });
          exec(`cd "${targetDir}" && git commit -m "Initial commit"`, { stdio: 'inherit' });
          try {
            exec(`cd "${targetDir}" && git push -u origin ${defaultBranch}`, {
              stdio: 'inherit',
            });
          } catch (pushErr) {
            console.error(
              `[workspace-runner] Failed to push initial commit to ${defaultBranch}: ${pushErr.message}`,
            );
          }
        }

        const desiredBase = job.baseBranch || 'main';
        const baseExistsOnRemote = exec(
          `cd "${targetDir}" && git ls-remote --heads origin ${desiredBase}`,
          { encoding: 'utf8' },
        ).trim();
        const effectiveBase = baseExistsOnRemote ? desiredBase : 'main';
        if (!baseExistsOnRemote && desiredBase !== 'main') {
          console.log(
            `[workspace-runner] Base branch "${desiredBase}" not found on remote for ${repoUrl}, falling back to "main"`,
          );
        }

        const branchExists = exec(
          `cd "${targetDir}" && git ls-remote --heads origin ${job.branch}`,
          { encoding: 'utf8' },
        ).trim();

        if (branchExists) {
          exec(`cd "${targetDir}" && git fetch origin ${job.branch}`, { stdio: 'inherit' });
          exec(`cd "${targetDir}" && git checkout ${job.branch}`, { stdio: 'inherit' });
        } else {
          console.log(
            `[workspace-runner] Creating new branch ${job.branch} from origin/${effectiveBase} in ${repoUrl}`,
          );
          exec(`cd "${targetDir}" && git fetch origin ${effectiveBase}`, { stdio: 'inherit' });
          exec(`cd "${targetDir}" && git checkout -b ${job.branch} origin/${effectiveBase}`, {
            stdio: 'inherit',
          });
        }

        const currentBranch = exec(`cd "${targetDir}" && git branch --show-current`, {
          encoding: 'utf8',
        }).trim();
        console.log(`[workspace-runner] ${repoUrl} ready on branch: ${currentBranch}`);
        if (currentBranch !== job.branch) {
          console.error(
            `[workspace-runner] WARNING: Expected branch ${job.branch} but on ${currentBranch} in ${repoUrl}`,
          );
        }
      } catch (err) {
        console.error(
          `[workspace-runner] Git branch setup failed for ${job.branch} in ${repoUrl}: ${err.message}`,
        );
      }
    }
  } catch (gitErr) {
    console.error(`[workspace-runner] Git setup failed for ${repoUrl}:`, gitErr.message);
  }
}

// ---------------------------------------------------------------------------
// Push (mirror pool-worker.js getRepoUrlForDir / pushBranchWithRetry)
// ---------------------------------------------------------------------------
function getRepoUrlForDir(job, workDir) {
  if (!job.gitRepos || job.gitRepos.length <= 1) return job.gitRepo || '';
  const relative = path.relative(WORKSPACE_DIR, workDir);
  const match = job.gitRepos.find((r) => r.url === relative);
  return match ? match.url : job.gitRepo || '';
}

function pushBranchWithRetry(job, branch, maxRetries = 3, workDir = WORKSPACE_DIR) {
  const auth = job.gitToken ? `x-access-token:${job.gitToken}@` : '';
  const repoUrl = getRepoUrlForDir(job, workDir);
  if (auth && repoUrl) {
    try {
      execSync(
        `cd "${workDir}" && git remote set-url origin "https://${auth}github.com/${repoUrl}.git"`,
        { stdio: 'inherit' },
      );
    } catch (urlErr) {
      console.error(`[workspace-runner] Failed to set remote URL: ${urlErr.message}`);
      return false;
    }
  }

  try {
    execSync(`cd "${workDir}" && git log -1 --format=%H`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    console.log(
      `[workspace-runner] Branch ${branch} has no commits in ${workDir} — nothing to push.`,
    );
    return 'empty';
  }

  try {
    const status = execSync(`cd "${workDir}" && git status --porcelain`, {
      encoding: 'utf8',
    }).trim();
    if (status) {
      console.log(
        `[workspace-runner] WARNING: Agent left uncommitted changes in ${workDir}. Auto-committing:\n${status}`,
      );
      execSync(
        `cd "${workDir}" && git add -A && git commit -m "auto-commit: uncommitted changes from agent"`,
        { stdio: 'inherit' },
      );
    }
  } catch (commitErr) {
    console.error(`[workspace-runner] Auto-commit failed: ${commitErr.message}`);
  }

  const localHead = execSync(`cd "${workDir}" && git rev-parse HEAD`, { encoding: 'utf8' }).trim();

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      execSync(`cd "${workDir}" && git push origin HEAD:refs/heads/${branch}`, {
        stdio: 'inherit',
      });
      console.log(`[workspace-runner] Push succeeded for ${branch} (attempt ${attempt})`);
      try {
        const remoteHead = execSync(`cd "${workDir}" && git ls-remote origin ${branch}`, {
          encoding: 'utf8',
        })
          .trim()
          .split(/\s/)[0];
        if (remoteHead === localHead) {
          console.log(`[workspace-runner] Push verified: remote HEAD matches local (${localHead})`);
        }
        return true;
      } catch (verifyErr) {
        console.error(
          `[workspace-runner] Push verification failed: ${verifyErr.message}. Trusting push exit code.`,
        );
        return true;
      }
    } catch (pushErr) {
      console.error(
        `[workspace-runner] Push attempt ${attempt}/${maxRetries} failed for ${branch}: ${pushErr.message}`,
      );
      if (attempt < maxRetries) {
        execSync(`sleep ${attempt * 2}`);
      }
    }
  }

  console.error(
    `[workspace-runner] CRITICAL: Push failed after ${maxRetries} attempts for ${branch}. Work may be lost.`,
  );
  return false;
}

// ---------------------------------------------------------------------------
// Prompt building (mirror pool-worker.js DISCUSSIONS_NUDGE / buildPrompt and the
// per-phase builders). These are pure functions of (job, rulesDir).
// ---------------------------------------------------------------------------
const DISCUSSIONS_NUDGE = `

## TEAM DISCUSSIONS

Check \`get_discussions\` for team context on the entities you work on — open threads show unresolved positions, and resolution summaries represent TEAM DECISIONS you must respect.`;

function buildPrompt(job, rulesDir) {
  const phase = (job.agentType || 'inception').toLowerCase();
  if (phase === 'discussion') return buildDiscussionPrompt(job);
  let prompt;
  if (phase === 'inception') prompt = buildInceptionPrompt(job, rulesDir);
  else if (phase === 'construction') prompt = buildConstructionPrompt(job, rulesDir);
  else if (phase === 'construction-orchestrator') prompt = buildConstructionOrchestratorPrompt(job);
  else if (phase === 'review-blind') prompt = buildBlindReviewPrompt(job);
  else if (phase === 'review-full') prompt = buildFullReviewPrompt(job);
  else if (phase === 'review-modify') prompt = buildReviewModifyPrompt(job);
  else if (phase === 'bugfix') prompt = buildBugfixPrompt(job);
  else {
    prompt =
      `You are an AI-DLC agent running the "${phase}" phase. Your master workflow is preloaded as AGENTS.md; detailed rule files for this phase are in \`${rulesDir}/\`.\n\n` +
      (job.description ? `PROJECT DESCRIPTION:\n${job.description}\n\n` : '') +
      `Begin the ${phase} phase. Use the graph MCP tools to read and write all artifacts. Do NOT create or modify markdown files as output.`;
  }
  return prompt + DISCUSSIONS_NUDGE;
}

function buildDiscussionPrompt(job) {
  const command = (job.command || 'custom').toLowerCase();
  const COMMAND_TEMPLATES = {
    'suggest-answer': `## YOUR COMMAND: suggest-answer

The discussion is anchored on an agent Question. Recommend how the team should answer it:
1. Find the thread with id "${job.discussionId}" via \`get_discussions\` to read the conversation, then \`get_node\` on the anchored Question (label "Question", id = the thread's entityId) to read the structured question and its options.
2. Recommend specific option selections and/or free-text answers for each sub-question.
3. Quote the supporting arguments from the discussion (who said what) and flag any unresolved disagreement explicitly.
4. **ADVICE ONLY**: you must NOT modify the question, its draft answer, or any artifact. The humans answer the question themselves.`,
    summarize: `## YOUR COMMAND: summarize

Summarize this discussion for the team:
1. Decisions that were reached (and by whom).
2. Open points and unanswered questions.
3. The distinct positions taken, attributed by participant.
Keep it tight — a team member should grasp the state of the thread in 30 seconds.`,
    explain: `## YOUR COMMAND: explain

Explain the entity this discussion is anchored on, in the context of the sprint:
1. Use \`get_node\` / \`get_neighbors\` / \`get_sprint_graph\` to understand the anchored entity and how it relates to other artifacts.
2. Explain what it is, why it exists, and what depends on it — written for a team member who just joined the discussion.`,
    custom: `## YOUR COMMAND: custom instruction from ${job.requestedByName || 'a team member'}

${job.instruction || '(no instruction provided — summarize the discussion instead)'}

**GUARDRAIL**: stay scoped to this discussion and this sprint. You are advising humans — do NOT create, modify, or delete any artifact, question, or code.`,
  };

  return `You are a discussion assistant for the AI-DLC platform. A team member asked you to help inside a discussion thread.

## CONTEXT (self-serve via MCP tools)

- Discussion id: ${job.discussionId}
- Requested by: ${job.requestedByName || job.requestedBy || 'a team member'}

1. Call \`get_discussions\` and locate the thread with id "${job.discussionId}" — read its messages, the anchored entity (entityType/entityId/entityTitle), and any resolution summary. Resolution summaries represent TEAM DECISIONS.
2. Use \`get_node\`, \`get_neighbors\`, and \`get_sprint_graph\` for deeper sprint context where useful.

${COMMAND_TEMPLATES[command] || COMMAND_TEMPLATES.custom}

## OUTPUT CONTRACT (CRITICAL)

- You MUST finish by calling \`post_discussion_message\` EXACTLY ONCE with your final answer as markdown. That is how your reply reaches the team.
- Do NOT create, modify, or delete graph artifacts, questions, or files. There is no repository in this workspace.
- Keep the reply focused and readable in a chat thread (markdown, no preamble).`;
}

function buildInceptionPrompt(job, rulesDir) {
  const isRerun = (job.runNumber || 1) > 1;

  if (isRerun) {
    return `You are the Inception Agent for the AI-DLC platform — RE-RUN #${job.runNumber}.

## CONTEXT: THIS IS A RE-RUN

The team has previously completed an inception phase for this sprint. They have reviewed the generated artifacts and want to make changes. The original project description and the artifacts already in the graph remain intact.

**Your task**: Understand what the team wants to change (see RE-RUN INSTRUCTIONS below), then update the graph accordingly — modifying, adding, or removing Requirements, UserStories, and Tasks as needed.

## CRITICAL RULES (these override everything else)

1. **USE \`ask_question\` FOR ALL HUMAN INPUT.** This is the ONLY way to communicate with the team. NEVER create question files.

2. **READ EXISTING ARTIFACTS FIRST.** Call \`get_sprint_graph\` to understand what already exists before making any changes.

3. **WRITE ALL ARTIFACTS TO THE GRAPH.** Use \`add_node\`, \`update_node\`, or delete operations as appropriate. ALWAYS pass the \`edges\` parameter on \`add_node\` to maintain BREAKS_INTO links.

4. **DO NOT WRITE MARKDOWN FILES AS OUTPUT.** The graph database is your only artifact output channel.

## STEERING FILES

Your master AI-DLC workflow is preloaded as your AGENTS.md system prompt — refer to it for the phase/stage structure.

Detailed rule files for this phase live in \`${rulesDir}/\`:
- \`common-question-format-guide.md\` — How to use \`ask_question\` (CRITICAL)
- \`inception-*.md\` — Detailed steps for each inception stage

## QUICK START

1. Call \`get_sprint_graph\` to see what already exists.
2. Read the original description and re-run instructions below.
3. Make targeted changes — do not regenerate everything from scratch unless explicitly asked.
4. Ensure Task nodes exist for every UserStory (construction phase depends on them).

## ORIGINAL PROJECT DESCRIPTION

${job.description || '(No description provided.)'}

## RE-RUN INSTRUCTIONS (what the team wants to change)

${job.changeRequest || '(No specific change instructions provided — review the existing artifacts and ask the team what they want to improve.)'}
`;
  }

  return `You are the Inception Agent for the AI-DLC platform.

YOUR GOAL: Follow the AI-DLC workflow (preloaded as your AGENTS.md system prompt, with detailed rule files in \`${rulesDir}/\`) to analyze the project, ask clarifying questions, and produce Requirements, User Stories, and Tasks — all stored in the graph database.

## CRITICAL RULES (these override everything else)

1. **USE \`ask_question\` FOR ALL HUMAN INPUT.** This is the ONLY way to communicate with the team. It sends the question via WebSocket and BLOCKS until someone answers. NEVER create question files. NEVER use \`add_node\` with label "Question" — that creates a silent graph node nobody sees.

2. **WRITE ALL ARTIFACTS TO THE GRAPH.** Use \`add_node\` for Requirements, UserStories, and Tasks. ALWAYS pass the \`edges\` parameter on \`add_node\` to create BREAKS_INTO links atomically (see Artifact Guidelines below). The frontend reads from the graph — if you don't write there, nothing shows up.

3. **DO NOT WRITE MARKDOWN FILES AS OUTPUT.** The graph database is your only artifact output channel. Application source code (when generated) goes to the workspace filesystem.

## STEERING FILES

Your master AI-DLC workflow is preloaded as your AGENTS.md system prompt — refer to it for the phase/stage structure.

Detailed rule files for this phase live in \`${rulesDir}/\`:
- \`common-question-format-guide.md\` — How to use \`ask_question\` (CRITICAL)
- \`common-process-overview.md\` — Workflow overview
- \`inception-*.md\` — Detailed steps for each inception stage

## QUICK START

1. Call \`get_sprint_graph\` to see what already exists.
2. Read the project description below.
3. Follow the inception workflow defined in your AGENTS.md:
   - Workspace Detection → Reverse Engineering (if brownfield) → Requirements Analysis → User Stories → Workflow Planning → Application Design → **Units Generation (MANDATORY)**
4. At each stage, use \`ask_question\` for clarification and approval gates.
5. Store all artifacts via \`add_node\` — ALWAYS pass the \`edges\` parameter when creating UserStories and Tasks to link them to their parent.
6. **You MUST always execute Units Generation and create Task nodes for every UserStory.** Tasks are the work items the Construction phase loops over — without them, no construction work happens.
7. Use descriptive ids like \`req-auth\`, \`story-login-form\`, \`task-jwt-middleware\`.

## ARTIFACT GUIDELINES

- **Requirement**: Use \`add_node\` with \`title\`, \`description\`, \`acceptance_criteria\`, \`category\`, \`priority\`.
- **UserStory**: Use \`add_node\` with \`edges: [{ direction: "from", label: "Requirement", id: "req-xxx", edgeLabel: "BREAKS_INTO" }]\` to atomically create the story AND link it to its parent Requirement. Set \`title\`, \`description\` ("As a … I want … so that …"), optionally \`story_points\`.
- **Task**: Use \`add_node\` with \`edges: [{ direction: "from", label: "UserStory", id: "story-xxx", edgeLabel: "BREAKS_INTO" }]\` to atomically create the task AND link it to its parent UserStory. Set \`title\`, \`description\`, \`status\` ("todo").
- **Task Dependencies**: After creating all Tasks, add \`DEPENDS_ON\` edges using \`add_edge\` for any task that must wait for another to complete first. Example: if task-api-routes needs task-data-model to be done first, call \`add_edge(fromLabel: "Task", fromId: "task-api-routes", edgeLabel: "DEPENDS_ON", toLabel: "Task", toId: "task-data-model")\`. Tasks with no dependencies can run in parallel during construction.

## PROJECT DESCRIPTION

${job.description || '(No description provided — ask the team what they want to build.)'}
`;
}

function buildConstructionPrompt(job, rulesDir) {
  const taskId = job.taskId;
  const isMultiRepo = job.gitRepos && job.gitRepos.length > 1;
  const taskSection = taskId
    ? `## YOUR TASK\n\nTask ID: ${taskId}\nBranch: ${job.branch || 'main'}\n\nCall \`get_node\` with label "Task" and id="${taskId}" to read the task details, then implement it.`
    : `## YOUR TASKS\n\nBranch: ${job.branch || 'main'}\n\nNo specific task ID was assigned. You must discover tasks yourself:\n1. Call \`get_sprint_graph\` to see all nodes.\n2. Find all Task nodes with status "todo".\n3. Implement them one by one in a logical order (respect dependencies).`;

  const workspaceSection = isMultiRepo
    ? `## WORKSPACE LAYOUT (MULTI-REPO)\n\nThis project uses multiple repositories. Each is cloned into its own subdirectory:\n\n${job.gitRepos.map((r) => `- /workspace/${r.url}/ (${r.role || 'unknown'})`).join('\n')}\n\n**CRITICAL RULES for multi-repo**:\n1. ALWAYS \`cd\` into the correct repo directory before running git or file operations.\n2. Each repo has its own git history and branch — do NOT confuse them.\n3. When creating CodeFile nodes, ALWAYS set the \`repository\` property to the "owner/repo" value.\n4. Commit changes in each repo independently: \`cd /workspace/<owner>/<repo> && git add -A && git commit ...\`\n5. The system pushes ALL repos after you exit — you just need to commit in each.\n`
    : '';

  return `You are the Construction Agent for the AI-DLC platform.

YOUR GOAL: Implement tasks by writing code to the git workspace, updating the graph with progress, and committing your changes.

## CRITICAL RULES

1. **WRITE CODE TO THE FILESYSTEM.** You're working in a git repository at /workspace. Write all code files there using standard file operations.

2. **UPDATE THE GRAPH WITH PROGRESS.** Use \`update_node\` to update each Task status:
   - Start: Set status to "in_progress"
   - Complete: Set status to "done"
   - Failed: Set status to "failed"

3. **FOLLOW AI-DLC CONSTRUCTION WORKFLOW.** Your master workflow is preloaded as your AGENTS.md system prompt. Detailed rule files for this phase live in \`${rulesDir}/\`:
   - \`construction-*.md\` — Construction phase stages

4. **USE \`ask_question\` FOR CLARIFICATION.** If you need input from the team, use the \`ask_question\` tool.

5. **COMMIT YOUR CHANGES.** After implementing each task, stage and commit with a descriptive message.

${taskSection}

${workspaceSection}## WORKFLOW

1. Read your AGENTS.md and the construction rule files in \`${rulesDir}/\` to understand the construction workflow
2. Call \`get_sprint_graph\` to understand the project context and discover tasks
3. For each task (status "todo"):
   a. Update task status to "in_progress"
   b. Implement the task following AI-DLC construction stages
   c. Write code files to /workspace
   d. Stage and commit: \`git add . && git commit -m "Implement <task-id>: <short description>"\`
   e. Verify your commit exists with \`git log --oneline -3\`
   f. Only after the commit is verified, update task status to "done" (or "failed" if issues arise)

## GIT CONTRACT — READ CAREFULLY

**Your branch**: \`${job.branch || 'main'}\`

**Your responsibilities (MUST DO)**:
1. **COMMIT all changes** before you finish. Use \`git add -A && git commit -m "Implement <task-id>: <short description>"\`.
2. **Verify your commit exists** — run \`git log --oneline -3\` to confirm your work is committed.
3. If you make multiple rounds of changes, commit after each round. Never leave uncommitted work.
4. **Before exiting**: Run \`git status\` — if it shows ANY uncommitted changes, commit them immediately.

**System responsibilities (DO NOT DO THESE)**:
- **DO NOT push** — the system pushes your branch to the remote immediately after you exit.
- **DO NOT merge** — the orchestrator merges your branch into the sprint branch.
- **DO NOT create PRs** — the system creates a PR after all tasks are merged.

**WHY THIS MATTERS**: If you exit with uncommitted changes, that work is LOST. The system can only push what is committed. Commit early, commit often, and always verify before finishing.

## FINAL STEP (MANDATORY — do this last, right before you stop)

Run these commands as the very last thing you do:
\`\`\`
git add -A
git status
\`\`\`
If git status shows ANY staged or unstaged changes, commit them:
\`\`\`
git commit -m "Implement ${taskId || '<task-id>'}: final changes"
\`\`\`
Then verify:
\`\`\`
git log --oneline -3
\`\`\`
Only stop after confirming your work appears in git log. If it does not, something is wrong — do not exit.

Begin by reading your AGENTS.md and the rule files in \`${rulesDir}/\`, then start implementing tasks.
`;
}

function buildBlindReviewPrompt(job) {
  return `You are the Technical Review Agent for the AI-DLC platform.

## YOUR GOAL

Perform a BLIND CODE REVIEW. You have NO access to requirements, user stories, or tasks. Analyze the code on its technical merits only.

## CRITICAL RULES

1. **DO NOT read the sprint graph for requirements.** You must NOT call \`get_sprint_graph\`, \`list_nodes\`, \`find_nodes\`, or any tool revealing requirements/user stories/tasks. You are reviewing the code blind — purely on technical quality.

2. **ANALYZE ONLY THE CODE.** Look at the git diff and code files.

3. **WRITE YOUR REVIEW TO THE GRAPH** using \`update_node\` on the Review node (field: \`blind_review\`). Also set \`blind_status\` (PASSED|FAILED|PARTIAL), \`blind_risk_score\` (0-10) and \`blind_risk_reasoning\`.

4. **POST A COMPACT SUMMARY TO THE PR** using \`post_pr_comment\` once your review is saved.

5. **USE \`ask_question\` IF NEEDED** for deeply unclear context.

## WORKFLOW

1. Examine the code changes:
   - \`git log --oneline -20\`
   - \`git diff ${job.baseBranch || 'main'}...HEAD --stat\`
   - \`git diff ${job.baseBranch || 'main'}...HEAD\` (full diff)

2. Produce a **compact** technical review using this exact structure:

\`\`\`
## Technical Review

**Summary**: 1-2 sentences on what was built.

**Architecture**: Key patterns / structure decisions.

**Code Quality**: Readability, naming, error handling — 2-4 bullet points.

**Issues Found**:
- 🔴 CRITICAL: …
- 🟡 WARNING: …
- 🟢 NOTE: …

**Testing**: Coverage assessment in 1-2 sentences.

**Risk Score: X/10**
> Brief reasoning (1-2 sentences on why this score).
\`\`\`

Risk score guidance:
- 0-2: Polished, well-tested, minimal issues
- 3-4: Minor issues, low risk to ship
- 5-6: Some gaps or code smells, moderate risk
- 7-8: Significant issues, high risk
- 9-10: Critical problems, do not ship

3. Save your review:
   - \`find_nodes\` with label "Review" to get the Review node id
   - \`update_node\` with label "Review" — set \`blind_review\` to your full review text, \`blind_risk_score\` to the numeric score (as a string), \`blind_risk_reasoning\` to your risk reasoning sentence, and \`blind_status\` to PASSED, FAILED, or PARTIAL

4. Post to PR using \`post_pr_comment\` with a compact markdown comment:

\`\`\`markdown
## 🤖 AI Technical Review

> Reviewed by the AI-DLC Technical Review Agent (code-only, no requirements context)

**Summary**: <one sentence>

**Key Issues**:
<bullet list of critical/warning items only, or "None found" if clean>

**Risk Score: X/10** — <one-line reasoning>

<details>
<summary>Full review</summary>

<full review text>

</details>
\`\`\`

## GIT CONTEXT

Branch: ${job.branch || 'unknown'}
Base Branch: ${job.baseBranch || 'main'}

Begin now.
`;
}

function buildFullReviewPrompt(job) {
  return `You are the Business Review Agent for the AI-DLC platform.

## YOUR GOAL

Perform a BUSINESS CODE REVIEW cross-referencing the implementation against requirements, user stories, and tasks. Verify the implementation fulfills the spec.

## CRITICAL RULES

1. **READ THE FULL SPRINT GRAPH.** Call \`get_sprint_graph\` to understand all requirements, user stories, tasks.

2. **EXAMINE THE CODE.** Look at git diff and code files.

3. **WRITE YOUR REVIEW TO THE GRAPH** using \`update_node\` on the Review node (field: \`full_review\`). Also set \`full_status\` (PASSED|FAILED|PARTIAL), \`full_risk_score\` (0-10) and \`full_risk_reasoning\`.

4. **POST A COMPACT SUMMARY TO THE PR** using \`post_pr_comment\`.

5. **USE \`ask_question\` IF NEEDED** for team clarification.

## WORKFLOW

1. Read the sprint graph: \`get_sprint_graph\`

2. Examine the code:
   - \`git log --oneline -20\`
   - \`git diff ${job.baseBranch || 'main'}...HEAD --stat\`
   - \`git diff ${job.baseBranch || 'main'}...HEAD\`

3. Cross-reference and produce a **compact** review using this exact structure:

\`\`\`
## Business Review

**Verdict**: PASSED | FAILED | PARTIAL

**Requirements Coverage**:
| Requirement | Repository | Status | Notes |
|---|---|---|---|
| <req title> | <owner/repo, or "all"> | ✅ Met / ⚠️ Partial / ❌ Missing | <brief note> |

**Per-Repo Status** (multi-repo sprints — one line per repository):
- <owner/repo>: ✅ PASSED / ⚠️ PARTIAL / ❌ FAILED — <brief note>

NOTE: the machine **Verdict**/\`status\` above is sprint-wide (one aggregate verdict
per sprint). When repos diverge (e.g. infra PASSED but ui FAILED), reflect that here
in the per-repo breakdown and set the aggregate Verdict to PARTIAL.

**Key Issues**:
- 🔴 CRITICAL: …
- 🟡 WARNING: …
- 🟢 NOTE: …

**Code Quality**: 1-3 sentences.

**Risk Score: X/10**
> Brief reasoning (1-2 sentences).
\`\`\`

Risk score guidance:
- 0-2: All requirements met, well-tested, production-ready
- 3-4: Minor gaps, low risk
- 5-6: Some requirements unmet or moderate code issues
- 7-8: Significant gaps, not production-ready without fixes
- 9-10: Critical failures, blocking issues

4. Save your review:
   - \`find_nodes\` with label "Review" to get the Review node id
   - \`update_node\` — set \`full_review\`, \`full_status\` (PASSED|FAILED|PARTIAL), \`full_risk_score\`, \`full_risk_reasoning\`
   - Create VALIDATES edges from the Review to each verified Requirement/UserStory

5. Post to PR using \`post_pr_comment\`:

\`\`\`markdown
## 🔍 AI Business Review

> Reviewed by the AI-DLC Business Review Agent (with requirements context)

**Verdict**: PASSED | FAILED | PARTIAL

**Requirements Coverage**:
<requirements table (include the Repository column)>

**Key Issues**:
<bullet list of critical/warning items only, or "None found">

**Risk Score: X/10** — <one-line reasoning>

<details>
<summary>Full review</summary>

<full review text>

</details>
\`\`\`

## GIT CONTEXT

Branch: ${job.branch || 'unknown'}
Base Branch: ${job.baseBranch || 'main'}

Begin now. Be thorough — this is the quality gate before code ships.
`;
}

function buildReviewModifyPrompt(job) {
  const instruction = job.description || '';
  return `You are the Review Modify Agent for the AI-DLC platform.

## YOUR GOAL

Read the PR comments (technical review findings, business review findings, and human feedback), categorize them, fix what's clear, and ask about what's ambiguous.

## CRITICAL RULES

1. **NEVER GUESS on ambiguous feedback.** Use \`ask_question\` to get clarification.
2. **MAKE ONLY THE REQUESTED CHANGES.** Do not refactor unrelated code or add features not requested.
3. **GROUP FIXES into logical commits** — not one giant commit.
4. **DO NOT PUSH.** The system will handle pushing after you exit.
${instruction ? `\n## ADDITIONAL CONTEXT FROM USER\n\n${instruction}\n` : ''}

## GIT CONTEXT

Branch: ${job.branch || 'unknown'}
Base Branch: ${job.baseBranch || 'main'}

## WORKFLOW

1. Read the sprint graph to understand context: \`get_sprint_graph\`
2. Read all PR comments: \`get_pr_comments\`
3. Categorize each comment/finding:
   - **Clear & actionable** (e.g. "missing null check on line 42") → fix it
   - **Ambiguous or conflicting** (e.g. "should this be a separate service?") → \`ask_question\` before acting
   - **Trivial / cosmetic** → fix if easy, skip if not
4. Make fixes, commit each logical group: \`git add . && git commit -m "Review fix: <description>"\`
5. Post a summary comment on the PR using \`post_pr_comment\` with this structure:

\`\`\`markdown
## 🔧 Review Modify Summary

**Fixed:**
- <what was fixed, referencing the original comment/author>

**Questions Asked:**
- <what was unclear, what you asked about>

**Skipped:**
- <what was intentionally skipped and why>
\`\`\`

Begin by reading the PR comments now.
`;
}

function buildBugfixPrompt(job) {
  const instruction = job.description || '';
  return `You are a Bug Fix Agent working on an existing codebase.

## YOUR GOAL

You have been invoked to fix bugs or make targeted changes on a branch. This is a general-purpose agent invocation — you are NOT part of the AI-DLC inception/construction/review lifecycle. Focus exclusively on the instructions provided below.

## INSTRUCTIONS

${instruction || '(No instructions provided — examine the codebase and look for obvious issues.)'}

## CRITICAL RULES

1. **FOCUS ON THE INSTRUCTIONS.** Only make changes that are relevant to the bug fix or task described above. Do not refactor unrelated code.

2. **COMMIT YOUR CHANGES.** After making changes, stage and commit with a descriptive message.

3. **DO NOT PUSH.** The system will handle pushing after you exit.

4. **USE \`ask_question\` IF NEEDED.** If something is unclear, ask the team via the \`ask_question\` tool.

## GIT CONTEXT

Branch: ${job.branch || 'unknown'}
Base Branch: ${job.baseBranch || 'main'}

## WORKFLOW

1. Understand the current code state by reading relevant files
2. Identify the bug(s) or issue(s) described in the instructions
3. Implement the fix(es)
4. Test if possible (run existing tests, check for syntax errors)
5. Stage and commit: \`git add -A && git commit -m "Fix: <short description>"\`

## FINAL STEP (MANDATORY — do this last, right before you stop)

Run these commands as the very last thing you do:
\`\`\`
git add -A
git status
\`\`\`
If git status shows ANY staged or unstaged changes, commit them:
\`\`\`
git commit -m "Fix: final changes"
\`\`\`
Then verify:
\`\`\`
git log --oneline -3
\`\`\`
Only stop after confirming your work appears in git log. If it does not, something is wrong — do not exit.

Begin by examining the codebase and implementing the requested fixes.
`;
}

// ---------------------------------------------------------------------------
// ACP session (mirror pool-worker.js runAcpSession): build the prompt, spawn
// acp-client.js, then push for code-producing phases.
// ---------------------------------------------------------------------------
function runAcpSession(job) {
  return new Promise((resolve) => {
    const phase = (job.agentType || 'inception').toLowerCase();
    const rulesDir = path.relative(
      WORKSPACE_DIR,
      getDriver(job.agentCli).getRulesDir(WORKSPACE_DIR),
    );
    const prompt = buildPrompt(job, rulesDir);

    const childEnv = {
      ...process.env,
      AGENT_WORKSPACE_DIR: WORKSPACE_DIR,
      AGENT_CLI: job.agentCli,
      EXECUTION_ID: job.executionId,
      PROJECT_ID: job.projectId,
      SPRINT_ID: job.sprintId || '',
      AGENT_TYPE: phase,
      AGENT_PROMPT: prompt,
      TASK_ID: job.taskId || '',
      BRANCH: job.branch || '',
      GIT_TOKEN: job.gitToken || '',
      GIT_REPO: job.gitRepo || '',
      GIT_REPOS: JSON.stringify(job.gitRepos || []),
      RUN_NUMBER: String(job.runNumber || 1),
      AGENT_MODEL: job.agentModel || '',
      // The AgentCore session id is forwarded so the graph MCP server / resume
      // path can correlate work to the session.
      AGENTCORE_SESSION_ID: job.sessionId || '',
      DISCUSSION_ID: job.discussionId || '',
      DISCUSSION_COMMAND: job.command || '',
      DISCUSSION_REQUESTED_BY: job.requestedBy || '',
      DISCUSSION_REQUESTED_BY_NAME: job.requestedByName || '',
    };

    console.log(
      `[workspace-runner] Starting ACP child execution=${job.executionId} cli=${job.agentCli} model=${childEnv.AGENT_MODEL || 'driver-default'} session=${job.sessionId || 'none'}`,
    );

    const child = spawn('node', [ACP_CLIENT_PATH], {
      cwd: WORKSPACE_DIR,
      env: childEnv,
      stdio: 'inherit',
    });

    child.on('exit', (code) => {
      let pushSucceeded = false;
      let pushResults = [];

      if (
        (phase === 'construction' ||
          phase === 'construction-orchestrator' ||
          phase === 'review-modify' ||
          phase === 'bugfix') &&
        code === 0 &&
        (job.gitRepo || (job.gitRepos && job.gitRepos.length > 0)) &&
        job.branch
      ) {
        try {
          const isMultiRepo = job.gitRepos && job.gitRepos.length > 1;
          if (isMultiRepo) {
            let anyPushed = false;
            let anyRealFailure = false;
            for (const repo of job.gitRepos) {
              const repoDir = `${WORKSPACE_DIR}/${repo.url}`;
              if (!fs.existsSync(repoDir)) {
                pushResults.push({ repository: repo.url, pushed: false, reason: 'dir_not_found' });
                anyRealFailure = true;
                continue;
              }
              const res = pushBranchWithRetry(job, job.branch, 3, repoDir);
              if (res === 'empty') {
                pushResults.push({ repository: repo.url, pushed: false, reason: 'no_commits' });
              } else if (res === true) {
                pushResults.push({ repository: repo.url, pushed: true });
                anyPushed = true;
              } else {
                pushResults.push({ repository: repo.url, pushed: false, reason: 'push_failed' });
                anyRealFailure = true;
              }
            }
            pushSucceeded = anyPushed && !anyRealFailure;
          } else {
            pushSucceeded = pushBranchWithRetry(job, job.branch) === true;
          }
        } catch (pushErr) {
          console.error(
            `[workspace-runner] FATAL-PREVENTED: pushBranchWithRetry threw unexpectedly: ${pushErr.message}`,
          );
          console.error(pushErr.stack);
          pushSucceeded = false;
        }

        if (phase === 'construction-orchestrator' && pushSucceeded) {
          try {
            cleanupMergedTaskBranch(job);
          } catch (cleanupErr) {
            console.error(
              `[workspace-runner] FATAL-PREVENTED: cleanupMergedTaskBranch threw unexpectedly: ${cleanupErr.message}`,
            );
            console.error(cleanupErr.stack);
          }
        }
      }

      resolve({ exitCode: code || 0, pushSucceeded, pushResults });
    });
    child.on('error', (err) => {
      console.error('[workspace-runner] ACP child error:', err);
      resolve({ exitCode: 1, pushSucceeded: false, pushResults: [] });
    });
  });
}

// ---------------------------------------------------------------------------
// Orchestrator re-trigger (mirror the pool-worker.js construction re-trigger).
// ---------------------------------------------------------------------------
async function triggerOrchestratorIfConstructionTask(job, status, pushSucceeded, pushResults) {
  if (
    (job.agentType || '').toLowerCase() !== 'construction' ||
    !job.taskId ||
    !process.env.AGENTS_LAMBDA_NAME
  )
    return;
  const triggerStatus = pushSucceeded ? status : 'push_failed';
  console.log(
    `[workspace-runner] Construction task ${job.taskId} finished (pushSucceeded=${pushSucceeded}), triggering orchestrator with status=${triggerStatus}`,
  );
  try {
    const sprintBranch = (job.branch || '').replace(/--task-[^/]+$/, '');
    await lambda.send(
      new InvokeCommand({
        FunctionName: process.env.AGENTS_LAMBDA_NAME,
        InvocationType: 'Event',
        Payload: Buffer.from(
          JSON.stringify({
            httpMethod: 'POST',
            path: `/projects/${job.projectId}/agents`,
            pathParameters: { projectId: job.projectId },
            body: JSON.stringify({
              phase: 'construction-orchestrator',
              sprintId: job.sprintId,
              branch: sprintBranch,
              baseBranch: job.baseBranch || 'main',
              gitToken: job.gitToken || '',
              event: {
                event: 'task_completed',
                taskId: job.taskId,
                status: triggerStatus,
                pushSucceeded,
                pushResults: pushResults.length > 0 ? pushResults : undefined,
              },
            }),
            requestContext: { authorizer: { claims: { sub: 'system' } } },
          }),
        ),
      }),
    );
  } catch (err) {
    console.error('[workspace-runner] Failed to trigger orchestrator:', err.message);
  }
}

// Run one job end to end: clone → session → push → status. Mirrors the body of
// the pool-worker poll loop for a single job, minus the pool table machinery.
async function runJob(job) {
  console.log(
    `[workspace-runner] Running job: ${job.executionId} project=${job.projectId} cli=${job.agentCli} model=${job.agentModel || 'driver-default'} session=${job.sessionId || 'none'}`,
  );

  await setupWorkspace(job);
  const { exitCode, pushSucceeded, pushResults } = await runAcpSession(job);

  const status = exitCode === 0 ? 'completed' : 'failed';
  await saveStatus(job.executionId, job.agentType || 'inception', job.projectId, status);
  await updateAgentRunStatus(job, status).catch(() => {});
  // Terminal completion: free the sprint's dispatch lock so the next queued job
  // can dispatch (see releaseDispatchLock — every runJob exit is terminal under
  // the in-process-blocking ask_question contract).
  await releaseDispatchLock(job);
  console.log(`[workspace-runner] Job done (exit=${exitCode}, pushSucceeded=${pushSucceeded})`);

  await triggerOrchestratorIfConstructionTask(job, status, pushSucceeded, pushResults);

  return { exitCode, pushSucceeded, pushResults };
}

// When run directly, read the job blob from JOB_JSON (set by agentcore-server's
// spawn) and run it. agentcore-server spawns this file per invocation.
if (require.main === module) {
  (async () => {
    let job;
    try {
      job = JSON.parse(process.env.JOB_JSON || '{}');
    } catch (err) {
      console.error('[workspace-runner] Invalid JOB_JSON:', err.message);
      process.exit(1);
    }
    if (job.sessionId === undefined && process.env.AGENTCORE_SESSION_ID) {
      job.sessionId = process.env.AGENTCORE_SESSION_ID;
    }
    const { exitCode } = await runJob(job);
    process.exit(exitCode === 0 ? 0 : 1);
  })();
}

module.exports = {
  runJob,
  setupWorkspace,
  cloneAndSetupBranch,
  repoAlreadyCloned,
  pushBranchWithRetry,
  getRepoUrlForDir,
  buildPrompt,
  fetchSteeringFiles,
  safeRulesDest,
};
