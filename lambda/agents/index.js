// Agents Lambda - handles agent dispatch, status, Q&A, and graph queries.
// Dispatch is AgentCore-only: new jobs are enqueued onto the FIFO jobs queue and
// the agent-dispatcher lambda InvokeAgentRuntime. The ECS warm pool has been
// decommissioned (Phase E of the ECS -> AgentCore migration, see
// docs/concepts/agent-compute-migration.md).
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  QueryCommand,
  GetCommand,
  UpdateCommand,
} = require('@aws-sdk/lib-dynamodb');
const { SSMClient, GetParametersCommand, PutParameterCommand } = require('@aws-sdk/client-ssm');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const {
  getNode,
  listNodes,
  findNodes,
  getNeighbors,
  updateNode,
  addNode,
  addEdge,
  hasMember,
} = require('./shared/graph-ddb');
const { buildResponse } = require('./shared/response');
const { resolveGitToken } = require('./shared/git-token');
const { validateMcpServersJson } = require('./shared/mcp-validator');
const { broadcastToSprintChannel } = require('./shared/ws-fanout');
const { normalizeCliModels, parseCliModels } = require('./shared/cli-models');

// Multi-tenant partitioning (the Gremlin PartitionStrategy) is deferred — the
// DynamoDB graph store does not replicate it. This file never used a partition
// strategy, so tenancy is simply deferred here. See the graph migration
// open-decisions doc (D7).

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({ region: process.env.AWS_REGION || 'us-east-1' });
const sqs = new SQSClient({});

// Dispatch is AgentCore-only since the Phase E cutover: every new job is enqueued
// onto the FIFO jobs queue (enqueueJob) and dispatched by the agent-dispatcher
// lambda via InvokeAgentRuntime. The ECS warm pool, its pool table, and the
// RunTask path are gone.
const AGENT_JOBS_QUEUE_URL = process.env.AGENT_JOBS_QUEUE_URL || '';

// CLIs baked into the AgentCore image (see lambda/agents-ecs/Dockerfile.agentcore:
// Kiro CLI, claude-agent-acp, opencode-ai). The serverless runtime has no live
// pool to scan, so capabilities are this static list.
const AGENTCORE_CLIS = ['claude', 'opencode', 'kiro'];

const RUNTIME_MODEL_OVERRIDE = {
  kiro: true,
  // Claude honors a runtime model override: the driver injects the resolved
  // model as ANTHROPIC_MODEL (a bare Bedrock cross-region inference profile ID)
  // into the claude-agent-acp subprocess. See lambda/agents-ecs/drivers/claude.js.
  claude: true,
  opencode: true,
};

// ---------------------------------------------------------------------------
// Repo / branch validation — authoritative gate before values reach the
// pool-worker, which interpolates them into shell `git` commands. The projects
// lambda validates on write, but legacy/pre-existing `git_repo` values were
// stored without validation, so we MUST re-validate here on the read path.
// Validators live in shared/ so the agents and projects lambdas can't drift.
// ---------------------------------------------------------------------------

const { isSafeRepo, isSafeRef } = require('./shared/repo-validation');

// --- AgentCore dispatch ---

// Enqueue a job onto the FIFO jobs queue for the agent-dispatcher lambda.
// MessageGroupId = sprintId serializes dispatch per sprint; MessageDeduplicationId
// = executionId makes the send idempotent (executionId is unique per request),
// so content-based dedup is disabled on the queue. This is the only dispatch path
// (the ECS warm pool was removed in Phase E).
async function enqueueJob(job) {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: AGENT_JOBS_QUEUE_URL,
      MessageBody: JSON.stringify(job),
      MessageGroupId: job.sprintId,
      MessageDeduplicationId: job.executionId,
    }),
  );
}

// ---------------------------------------------------------------------------
// CLI pre-flight checks
//
// Before dispatching a job we verify the selected CLI has the credentials it
// needs. Without this, a misconfigured CLI (missing/invalid SSM key) results
// in a silently hung job: the worker catches the auth error internally, never
// advertises the CLI, and the job only times out after 45 minutes.
// ---------------------------------------------------------------------------

// CLI -> SSM parameter that stores its credential. Must stay in sync with
// the `${prefix}/...` keys used by the GET/PUT /agents/settings handlers above.
function ssmPathForCli(cliName) {
  const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
  if (!prefix) return null;
  if (cliName === 'kiro') return `${prefix}/kiro-api-key`;
  if (cliName === 'claude' || cliName === 'opencode') return `${prefix}/bedrock-bearer-token`;
  return null;
}

function humanCliName(cliName) {
  return cliName === 'kiro'
    ? 'Kiro'
    : cliName === 'claude'
      ? 'Claude'
      : cliName === 'opencode'
        ? 'OpenCode'
        : cliName;
}

function modelSettingsPath() {
  const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
  return prefix ? `${prefix}/cli-models` : '';
}

function resolveAgentModel(projectCliModels, globalCliModels, cliName) {
  const projectModel = projectCliModels?.[cliName];
  if (projectModel) return { model: projectModel, source: 'project' };
  const globalModel = globalCliModels?.[cliName];
  if (globalModel) return { model: globalModel, source: 'global' };
  return { model: '', source: 'fallback' };
}

async function loadGlobalCliModels() {
  const path = modelSettingsPath();
  if (!path) return {};
  try {
    const result = await ssm.send(
      new GetParametersCommand({
        Names: [path],
        WithDecryption: false,
      }),
    );
    return parseCliModels(result.Parameters?.[0]?.Value || '{}');
  } catch (err) {
    console.warn('[settings] Failed to load global CLI models:', err.message);
    return {};
  }
}

/**
 * Returns { configured: true } if the SSM parameter for the CLI's credential
 * is set to a non-placeholder value, otherwise { configured: false, reason }.
 */
async function checkCliConfigured(cliName) {
  const ssmPath = ssmPathForCli(cliName);
  if (!ssmPath) {
    return { configured: false, reason: `No SSM path mapped for CLI "${cliName}"` };
  }
  try {
    const result = await ssm.send(
      new GetParametersCommand({
        Names: [ssmPath],
        WithDecryption: true,
      }),
    );
    const param = (result.Parameters || [])[0];
    const value = param?.Value || '';
    if (!value || value === 'placeholder') {
      const human = humanCliName(cliName);
      const credLabel = cliName === 'kiro' ? 'API key' : 'Bedrock bearer token';
      return {
        configured: false,
        reason: `${human} is not configured. Set the ${credLabel} in Admin → Agent Settings before starting agents for this project.`,
      };
    }
    return { configured: true };
  } catch (err) {
    return {
      configured: false,
      reason: `Could not read credential for ${humanCliName(cliName)} from SSM: ${err.message}`,
    };
  }
}

// --- Handler ---

exports.handler = async (event) => {
  const response = buildResponse(event);
  const { httpMethod, path = '', pathParameters, body } = event;
  const projectId = pathParameters?.projectId;
  const taskId = pathParameters?.taskId ? decodeURIComponent(pathParameters.taskId) : null;
  const questionId = pathParameters?.questionId;
  const workerId = pathParameters?.workerId;
  const reqId = pathParameters?.reqId;
  const storyId = pathParameters?.storyId;

  try {
    // ===== AGENT SETTINGS (SSM-backed, editable via Admin UI) =====

    // GET /agents/settings — read bearer token, Kiro API key, and MCP servers from SSM
    if (httpMethod === 'GET' && path.endsWith('/settings')) {
      const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
      const bearerPath = `${prefix}/bedrock-bearer-token`;
      const mcpPath = `${prefix}/mcp-servers`;
      const kiroApiKeyPath = `${prefix}/kiro-api-key`;
      const cliModelsPath = `${prefix}/cli-models`;
      try {
        const result = await ssm.send(
          new GetParametersCommand({
            Names: [bearerPath, mcpPath, kiroApiKeyPath, cliModelsPath],
            WithDecryption: true,
          }),
        );
        const byName = {};
        for (const p of result.Parameters || []) byName[p.Name] = p.Value;
        const bearerToken = byName[bearerPath] || '';
        const kiroApiKey = byName[kiroApiKeyPath] || '';
        const mcpServersRaw = byName[mcpPath] || '[]';
        const cliModels = parseCliModels(byName[cliModelsPath] || '{}');
        // Return secrets as masked flags (never send the raw values to the browser)
        return response(200, {
          bedrockBearerTokenSet: bearerToken !== '' && bearerToken !== 'placeholder',
          kiroApiKeySet: kiroApiKey !== '' && kiroApiKey !== 'placeholder',
          mcpServers: mcpServersRaw,
          cliModels,
        });
      } catch (err) {
        console.error('[settings] GET failed:', err.message);
        return response(500, { error: 'Failed to load settings from SSM' });
      }
    }

    // PUT /agents/settings — write bearer token, Kiro API key, and/or MCP servers to SSM
    if (httpMethod === 'PUT' && path.endsWith('/settings')) {
      const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
      const input = JSON.parse(body || '{}');
      const errors = [];

      if (typeof input.bedrockBearerToken === 'string') {
        // Empty string clears the token (stored as literal "placeholder" sentinel)
        const value = input.bedrockBearerToken.trim() || 'placeholder';
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/bedrock-bearer-token`,
              Value: value,
              Type: 'SecureString',
              Overwrite: true,
            }),
          );
        } catch (err) {
          console.error('[settings] Failed to write bearer token:', err.message);
          errors.push('bedrockBearerToken: ' + err.message);
        }
      }

      if (typeof input.kiroApiKey === 'string') {
        const value = input.kiroApiKey.trim() || 'placeholder';
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/kiro-api-key`,
              Value: value,
              Type: 'SecureString',
              Overwrite: true,
            }),
          );
        } catch (err) {
          console.error('[settings] Failed to write Kiro API key:', err.message);
          errors.push('kiroApiKey: ' + err.message);
        }
      }

      if (typeof input.mcpServers === 'string') {
        const validation = validateMcpServersJson(input.mcpServers);
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid MCP servers configuration',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/mcp-servers`,
              Value: input.mcpServers,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          console.error('[settings] Failed to write MCP servers:', err.message);
          errors.push('mcpServers: ' + err.message);
        }
      }

      if (input.cliModels !== undefined) {
        const validation = normalizeCliModels(input.cliModels);
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid CLI model configuration',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/cli-models`,
              Value: JSON.stringify(validation.value),
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          console.error('[settings] Failed to write CLI models:', err.message);
          errors.push('cliModels: ' + err.message);
        }
      }

      if (errors.length > 0) return response(500, { error: errors.join('; ') });
      return response(200, { saved: true });
    }

    // ===== POOL ADMIN ENDPOINTS (AgentCore serverless — no live pool) =====
    // The frontend Admin page still calls these; under AgentCore there is no
    // warm pool to manage, so capabilities are static and the pool ops are no-ops
    // (they MUST return 200 so the Admin page does not surface an error).

    // GET /agents/capabilities — CLIs baked into the AgentCore image.
    if (httpMethod === 'GET' && path.endsWith('/capabilities')) {
      return response(200, {
        available: [...AGENTCORE_CLIS],
        runtimeModelOverride: RUNTIME_MODEL_OVERRIDE,
      });
    }

    // GET /agents/pool — serverless: no workers to list, scale-to-zero.
    if (httpMethod === 'GET' && path.endsWith('/pool') && !workerId) {
      return response(200, { workers: [], currentVersion: 'agentcore', poolSize: 0 });
    }

    // POST /agents/pool/warm, POST /agents/pool/recycle, DELETE /agents/pool/{workerId}
    // — warm-pool operations with no meaning under AgentCore. No-op (200).
    if (
      (httpMethod === 'POST' && (path.endsWith('/pool/warm') || path.endsWith('/pool/recycle'))) ||
      (httpMethod === 'DELETE' && workerId)
    ) {
      return response(200, {
        ok: true,
        message: 'AgentCore is serverless (scale-to-zero); no pool to manage.',
      });
    }

    // ===== PROJECT AGENT ENDPOINTS =====

    // POST /projects/{projectId}/agents - Start agent
    if (httpMethod === 'POST' && path.endsWith('/agents') && projectId && !taskId) {
      const userId = event.requestContext?.authorizer?.claims?.sub;
      const input = JSON.parse(body || '{}');
      const executionId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      // Discussion assists run as a pool-worker phase with NO workspace —
      // no git clone/branch/push, no repo validation, no git token, and most
      // importantly NO Sprint current_* writes (assists must never hijack the
      // sprint status shown on phase pages). The AgentRun vertex is the
      // assist's only run-tracking record.
      const isDiscussion = (input.phase || '').toLowerCase() === 'discussion';
      if (isDiscussion && (!input.sprintId || !input.discussionId)) {
        return response(400, {
          error: 'Invalid discussion job',
          message: 'phase=discussion requires sprintId and discussionId',
        });
      }

      let gitRepo = '',
        description = input.description || '',
        sprintPhase = '',
        projectAgentCli = 'kiro';
      let projectCliModels = {};
      let gitRepos = [];
      let isMember = false;
      {
        const project = await getNode({ label: 'Project', id: projectId });
        if (project) {
          gitRepo = project.git_repo || '';
          projectAgentCli = project.agent_cli || 'kiro';
          projectCliModels = parseCliModels(project.cli_models || '{}');
        }
        // Fetch all Repository nodes linked to the project (multi-repo support).
        // The projects lambda writes these Repository nodes + HAS_REPO edges to
        // the DynamoDB graph store (now migrated), so this read is authoritative.
        // `project.git_repo` is still used as the fallback below when a project
        // has no Repository nodes yet (e.g. created without a gitRepo) — that
        // path is still semantically needed, so it is preserved.
        const { nodes: repoNodes } = await getNeighbors({
          label: 'Project',
          id: projectId,
          direction: 'out',
          edgeLabel: 'HAS_REPO',
        });
        const repoVertices = repoNodes.filter((n) => n.label === 'Repository');
        if (repoVertices.length > 0) {
          gitRepos = repoVertices.map((r) => ({
            url: r.url || '',
            role: r.role || 'unknown',
            detectedStack: r.detected_stack || '',
          }));
          // Ensure gitRepo (primary) is derived from repos list for backward compat
          const primary = gitRepos.find((r) => r.role === 'primary') || gitRepos[0];
          if (primary && !gitRepo) gitRepo = primary.url;
        }
        if (input.sprintId) {
          const sprint = await getNode({ label: 'Sprint', id: input.sprintId });
          if (sprint) {
            sprintPhase = sprint.phase || 'INCEPTION';
            description = description || sprint.description || '';
          }
        }
        // Verify the requesting user is a member of this project
        if (userId) {
          isMember = await hasMember({ projectId, userId });
        }
      }

      // Allow system/orchestrator re-triggers to bypass membership check
      if (!isMember && userId !== 'system' && userId !== 'orchestrator') {
        return response(403, {
          error: 'Access denied',
          message: 'You are not a member of this project',
        });
      }

      // Pre-flight: verify the project's selected CLI has credentials configured.
      // Without this check, a misconfigured CLI (missing/invalid SSM key) would
      // cause the agent's authenticate() to silently fail and the job would hang
      // until the stale timeout. System/orchestrator re-triggers skip this check
      // because they represent internal re-entries for jobs already past the
      // user-facing gate.
      if (userId !== 'system' && userId !== 'orchestrator') {
        const preflight = await checkCliConfigured(projectAgentCli);
        if (!preflight.configured) {
          return response(400, {
            error: 'cli_unavailable',
            cli: projectAgentCli,
            message: preflight.reason,
            actionHref: '/admin#agent-settings',
            actionLabel: 'Open Agent Settings',
          });
        }
      }

      // Look up user's GitHub token from git connections table.
      // Discussion assists have no repository — skip the git plumbing entirely.
      let gitToken = '';
      if (isDiscussion) {
        gitRepo = '';
        gitRepos = [];
      }
      if (!isDiscussion && userId && process.env.GIT_CONNECTIONS_TABLE) {
        try {
          const { Item } = await ddb.send(
            new GetCommand({
              TableName: process.env.GIT_CONNECTIONS_TABLE,
              Key: { userId },
            }),
          );
          if (Item?.parameterName || Item?.accessToken) {
            gitToken = await resolveGitToken(ssm, Item);
          }
        } catch (e) {
          console.error('Failed to fetch git token:', e.message);
        }
      }

      // Fall back to gitToken passed in request body (used by orchestrator/system re-triggers)
      if (!gitToken && input.gitToken) {
        gitToken = input.gitToken;
      }

      // Require GitHub connection for projects with a git repo
      if (gitRepo && !gitToken) {
        return response(400, {
          error: 'GitHub not connected',
          message:
            'You must connect your GitHub account before running agents on this project. Go to project settings to connect GitHub.',
        });
      }

      // SECURITY: re-validate every repo URL and git ref before they reach the
      // pool-worker, which interpolates them into shell `git` commands. Legacy
      // `git_repo` values may predate the projects-lambda write-time validation,
      // so this read-path gate is authoritative against command injection.
      for (const url of [gitRepo, ...gitRepos.map((r) => r.url)].filter(Boolean)) {
        if (!isSafeRepo(url)) {
          console.error(`[agents] Rejecting job: unsafe repository url ${JSON.stringify(url)}`);
          return response(400, {
            error: 'Invalid repository',
            message: 'A linked repository URL contains unsafe characters and cannot be cloned.',
          });
        }
      }
      for (const ref of [input.branch, input.baseBranch].filter(Boolean)) {
        if (!isSafeRef(ref)) {
          console.error(`[agents] Rejecting job: unsafe git ref ${JSON.stringify(ref)}`);
          return response(400, {
            error: 'Invalid branch',
            message: 'The branch name contains characters that are not allowed.',
          });
        }
      }

      const globalCliModels = await loadGlobalCliModels();
      const resolvedModel = resolveAgentModel(projectCliModels, globalCliModels, projectAgentCli);
      console.log(
        `[agents] resolved model execution=${executionId} project=${projectId} cli=${projectAgentCli} source=${resolvedModel.source} model=${resolvedModel.model || 'driver-default'}`,
      );

      const job = {
        executionId,
        projectId,
        agentType: input.phase || sprintPhase || 'inception',
        description,
        gitRepo,
        gitRepos,
        userId: userId || '',
        sprintId: input.sprintId || '',
        taskId: input.taskId || '',
        branch: input.branch || '',
        baseBranch: input.baseBranch || 'main',
        gitToken,
        event: input.event || null,
        runNumber: 1,
        changeRequest: input.changeRequest || '',
        agentCli: projectAgentCli,
        agentModel: resolvedModel.model,
        // Discussion-assist job fields — empty for other phases.
        discussionId: input.discussionId || '',
        command: input.command || '',
        instruction: input.instruction || '',
        requestedBy: input.requestedBy || userId || '',
        requestedByName: input.requestedByName || '',
      };

      // Enqueue the job onto the FIFO jobs queue; the agent-dispatcher lambda
      // acquires the per-sprint lock and InvokeAgentRuntime. There is no ECS task
      // ARN, so the executionId stands in as the execution pointer for the status
      // writes below (the status reads already treat executionId as the source of
      // truth via AGENT_OUTPUTS_TABLE).
      await enqueueJob(job);
      const taskArn = executionId;

      try {
        // Store execution info on Task node for sub-agents
        if (input.taskId) {
          await updateNode({
            label: 'Task',
            id: input.taskId,
            properties: {
              task_execution_id: executionId,
              task_execution_arn: taskArn,
              task_execution_status: 'RUNNING',
              task_dispatched_at: new Date().toISOString(),
              status: 'in_progress',
            },
          });
        }

        // Store execution info on Sprint node (NEW: replaces Project storage)
        if (input.sprintId) {
          const sprintProps = {
            current_execution_arn: taskArn,
            current_execution_id: executionId,
            current_agent_type: job.agentType,
            current_agent_status: 'running',
            agent_started_at: new Date().toISOString(),
          };

          // Update sprint phase only for inception (other phases require manual approval)
          const agentType = (job.agentType || '').toLowerCase();
          if (agentType === 'inception') {
            sprintProps.phase = 'INCEPTION';
          }
          // Note: CONSTRUCTION and REVIEW phases are set via manual approval in the UI

          if (isDiscussion) {
            // Discussion assist: AgentRun only, keyed run-{executionId} —
            // per-sprint {n} counters race across concurrent assists in
            // different threads (locks are per discussion, not per sprint).
            // NEVER touch Sprint current_* properties. The AgentRun and its
            // HAS_AGENT_RUN edge are sprint-scoped, like every other AgentRun.
            const runId = `run-${executionId}`;
            await addNode({
              scope: { sprintId: input.sprintId },
              label: 'AgentRun',
              id: runId,
              properties: {
                phase: 'DISCUSSION',
                agent_type: 'discussion',
                run_number: 1,
                execution_id: executionId,
                status: 'running',
                started_at: new Date().toISOString(),
                sprint_id: input.sprintId,
                discussion_id: input.discussionId,
                command: input.command || '',
                requested_by: input.requestedBy || userId || '',
                requested_by_name: input.requestedByName || '',
              },
            });
            await addEdge({
              scope: { sprintId: input.sprintId },
              edgeLabel: 'HAS_AGENT_RUN',
              from: { label: 'Sprint', id: input.sprintId },
              to: { label: 'AgentRun', id: runId },
            });
          } else {
            await updateNode({ label: 'Sprint', id: input.sprintId, properties: sprintProps });

            // When a construction-orchestrator re-run starts (run_number > 1), mark any
            // existing Review nodes for this sprint as stale so the review phase creates fresh ones.
            const isConstructionOrchestrator =
              (job.agentType || '').toLowerCase() === 'construction-orchestrator';
            if (isConstructionOrchestrator) {
              try {
                const reviews = await listNodes({ sprintId: input.sprintId, label: 'Review' });
                for (const r of reviews.filter((x) => x.stale !== 'true')) {
                  await updateNode({
                    label: 'Review',
                    id: r.id,
                    properties: { stale: 'true', stale_at: new Date().toISOString() },
                  });
                }
              } catch (staleErr) {
                // Non-fatal: construction proceeds even if stale-marking fails, but
                // log distinctly so a silent regression surfaces in CloudWatch
                // instead of leaving reviews permanently un-stale.
                console.error(
                  `[stale-review] Failed to mark Review nodes stale for sprint ${input.sprintId}:`,
                  staleErr,
                );
              }
            }

            // Compute run_number for this phase and create an AgentRun node.
            // Only track top-level phase agents (not sub-agents like construction task workers).
            const isTopLevelAgent = !input.taskId;
            if (isTopLevelAgent) {
              const normalizedPhase = (job.agentType || 'inception')
                .toLowerCase()
                .replace('construction-orchestrator', 'construction')
                .replace(/^review.*/, 'review');
              const phaseLabel = normalizedPhase.toUpperCase();

              // Count existing AgentRun nodes for this sprint+phase to determine run_number
              const runs = await listNodes({ sprintId: input.sprintId, label: 'AgentRun' });
              const existing = runs.filter((r) => r.phase === phaseLabel).length;
              const runNumber = existing + 1;
              job.runNumber = runNumber;

              const runId = `run-${input.sprintId}-${phaseLabel.toLowerCase()}-${runNumber}`;
              await addNode({
                scope: { sprintId: input.sprintId },
                label: 'AgentRun',
                id: runId,
                properties: {
                  phase: phaseLabel,
                  agent_type: job.agentType,
                  run_number: runNumber,
                  execution_id: executionId,
                  status: 'running',
                  started_at: new Date().toISOString(),
                  sprint_id: input.sprintId,
                  change_request: input.changeRequest || '',
                },
              });
              await addEdge({
                scope: { sprintId: input.sprintId },
                edgeLabel: 'HAS_AGENT_RUN',
                from: { label: 'Sprint', id: input.sprintId },
                to: { label: 'AgentRun', id: runId },
              });
            }
          }
        } else {
          // Fallback: Store on Project node for backward compatibility
          await updateNode({
            label: 'Project',
            id: projectId,
            properties: {
              current_execution_arn: taskArn,
              current_execution_id: executionId,
              current_execution_status: 'RUNNING',
            },
          });
        }
      } catch (e) {
        console.error('Neptune write failed:', e.message);
      }

      return response(200, { executionArn: taskArn, executionId });
    }

    // GET /projects/{projectId}/agents/tasks - Per-task agent status for construction
    if (httpMethod === 'GET' && path.endsWith('/agents/tasks') && projectId) {
      const sprintId = event.queryStringParameters?.sprintId;
      if (!sprintId) return response(400, { error: 'sprintId query parameter required' });
      const tasks = await listNodes({ sprintId, label: 'Task' });
      const taskStatuses = tasks.map((t) => ({
        taskId: t.id,
        title: t.title,
        status: t.status,
        executionId: t.task_execution_id || null,
        executionArn: t.task_execution_arn || null,
        executionStatus: t.task_execution_status || null,
      }));
      return response(200, { tasks: taskStatuses });
    }

    // GET /projects/{projectId}/agents
    if (httpMethod === 'GET' && path.endsWith('/agents') && projectId && !reqId && !storyId) {
      const sprintId = event.queryStringParameters?.sprintId;
      console.log('[GET /agents] projectId:', projectId, 'sprintId:', sprintId);

      // Use Sprint node if sprintId provided, otherwise fallback to Project
      const vertexLabel = sprintId ? 'Sprint' : 'Project';
      const vertexId = sprintId || projectId;
      console.log('[GET /agents] Querying vertex:', vertexLabel, 'id:', vertexId);

      const node = await getNode({ label: vertexLabel, id: vertexId });
      if (!node) return response(200, { executionArn: null, executionId: null, status: null });

      const arn = node.current_execution_arn || null;
      const execId = node.current_execution_id || null;
      const agentStartedAt = node.agent_started_at || null;
      // Log only execId; ARN contains account ID and is considered sensitive
      console.log('[GET /agents] execId:', execId, 'hasArn:', !!arn);

      // Helper to write terminal status to Sprint and AgentRun nodes
      const writeTerminalStatus = async (statusStr, execIdForRun) => {
        const completedAt = new Date().toISOString();
        await updateNode({
          label: vertexLabel,
          id: vertexId,
          properties: { current_agent_status: statusStr, agent_completed_at: completedAt },
        });
        if (execIdForRun) {
          const runs = await findNodes({
            label: 'AgentRun',
            property: 'execution_id',
            value: execIdForRun,
          });
          for (const r of runs) {
            await updateNode({
              label: 'AgentRun',
              id: r.id,
              properties: { status: statusStr, completed_at: completedAt },
            }).catch(() => {});
          }
        }
      };

      // Under AgentCore there is no pool table to consult — AGENT_OUTPUTS_TABLE
      // (written by the agent's saveStatus) is the source of truth for terminal
      // status, and the Sprint/Project node's current_agent_status reflects the
      // in-flight run.
      if (arn) {
        // Stale timeout: if agent_started_at > 45 min ago and no terminal output
        // has landed, mark as failed (the AgentCore session has long since gone).
        const STALE_AGENT_MS = 45 * 60 * 1000;
        if (agentStartedAt) {
          const elapsed = Date.now() - new Date(agentStartedAt).getTime();
          if (elapsed > STALE_AGENT_MS) {
            console.log(
              `[GET /agents] Agent stale (${Math.round(elapsed / 60000)}m), marking as failed`,
            );
            await writeTerminalStatus('failed', execId);
            return response(200, { executionArn: arn, executionId: execId, status: 'FAILED' });
          }
        }

        // Check agent-outputs for final status
        if (process.env.AGENT_OUTPUTS_TABLE && execId) {
          const outputQuery = await ddb.send(
            new QueryCommand({
              TableName: process.env.AGENT_OUTPUTS_TABLE,
              KeyConditionExpression: 'executionId = :eid',
              ExpressionAttributeValues: { ':eid': execId },
              Limit: 1,
            }),
          );
          const outputItem = outputQuery.Items?.[0];
          if (outputItem) {
            const s = outputItem.status;
            const mapped = s === 'completed' ? 'SUCCEEDED' : s === 'failed' ? 'FAILED' : 'RUNNING';
            const statusStr = mapped.toLowerCase();
            if (mapped === 'SUCCEEDED' || mapped === 'FAILED') {
              await writeTerminalStatus(statusStr, execId);
            } else {
              await updateNode({
                label: vertexLabel,
                id: vertexId,
                properties: { current_agent_status: statusStr },
              });
            }
            return response(200, { executionArn: arn, executionId: execId, status: mapped });
          }
        }

        // No terminal output yet and not stale — the run is still in flight. Map
        // the node's current_agent_status to the API status the frontend expects.
        const nodeStatus = (node.current_agent_status || 'running').toLowerCase();
        const mapped =
          nodeStatus === 'completed'
            ? 'SUCCEEDED'
            : nodeStatus === 'failed'
              ? 'FAILED'
              : nodeStatus === 'cancelled'
                ? 'STOPPED'
                : 'RUNNING';
        return response(200, { executionArn: arn, executionId: execId, status: mapped });
      }

      return response(200, { executionArn: null, executionId: null, status: null });
    }

    // GET /agents/{taskId}/questions
    if (httpMethod === 'GET' && taskId && path.endsWith('/questions')) {
      const result = await ddb.send(
        new QueryCommand({
          TableName: process.env.QUESTIONS_TABLE,
          IndexName: 'AgentTaskIdIndex',
          KeyConditionExpression: 'agentTaskId = :taskId',
          ExpressionAttributeValues: { ':taskId': taskId },
        }),
      );
      return response(200, { questions: result.Items });
    }

    // POST /agents/{taskId}/questions/{questionId}/answer
    if (httpMethod === 'POST' && questionId) {
      const { structuredAnswer } = JSON.parse(body);
      const claims = event.requestContext.authorizer.claims;
      const userId = claims.sub;
      const userName = claims['custom:display_name'] || claims.email || '';
      const question = await ddb.send(
        new GetCommand({ TableName: process.env.QUESTIONS_TABLE, Key: { questionId } }),
      );
      if (!question.Item) return response(404, { error: 'Question not found' });
      const structuredAnswerJson =
        typeof structuredAnswer === 'string' ? structuredAnswer : JSON.stringify(structuredAnswer);
      await ddb.send(
        new UpdateCommand({
          TableName: process.env.QUESTIONS_TABLE,
          Key: { questionId },
          UpdateExpression:
            'SET #s = :s, structuredAnswer = :a, answeredBy = :u, answeredByName = :n, answeredAt = :t',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':s': 'answered',
            ':a': structuredAnswerJson,
            ':u': userId,
            ':n': userName,
            // Epoch millis: the agent-questions DynamoDB table stores all
            // timestamps as Date.now() (createdAt in submit-question, the
            // answer-question lambda) and the frontend types them as number.
            // The Neptune graph uses ISO-8601 strings throughout — the sync
            // below follows that convention instead.
            ':t': Date.now(),
          },
        }),
      );
      // Best-effort sync to the Neptune Question vertex: the sprint pages and
      // Q&A history render questions from Neptune, so without this the question
      // would stay "pending" there and the responder would not be traceable.
      try {
        await updateNode({
          label: 'Question',
          id: questionId,
          properties: {
            structured_answer: structuredAnswerJson,
            answered_by: userId,
            answered_by_name: userName,
            answered_at: new Date().toISOString(),
          },
        });
      } catch (e) {
        // The DynamoDB write above already succeeded, so the agent will see the
        // answer; only the sprint pages would lag (question stays pending there
        // until re-answered). Emit a CloudWatch metric (Embedded Metric Format)
        // so the failure rate can be alarmed on, rather than failing the request.
        console.error('Neptune question sync failed:', e.message);
        console.log(
          JSON.stringify({
            _aws: {
              Timestamp: Date.now(),
              CloudWatchMetrics: [
                {
                  Namespace: 'collaborative-ai-dlc',
                  Dimensions: [['Lambda']],
                  Metrics: [{ Name: 'NeptuneQuestionSyncFailure', Unit: 'Count' }],
                },
              ],
            },
            Lambda: 'agents',
            NeptuneQuestionSyncFailure: 1,
            questionId,
          }),
        );
      }

      // Server-origin reload hint: peers re-fetch the answered question.
      // Replaces the client broadcast.
      if (question.Item.sprintId) {
        await broadcastToSprintChannel(question.Item.sprintId, {
          action: 'question.answered',
          sprintId: question.Item.sprintId,
          questionId,
        });
      }

      return response(200, { success: true });
    }

    // GET /agents/{taskId}
    if (httpMethod === 'GET' && taskId && !questionId) {
      // AGENT_OUTPUTS_TABLE is the source of truth for terminal status.
      // taskId is the executionId (exec-...) under AgentCore.
      if (process.env.AGENT_OUTPUTS_TABLE) {
        // Try taskId directly as executionId
        let outputQuery = await ddb.send(
          new QueryCommand({
            TableName: process.env.AGENT_OUTPUTS_TABLE,
            KeyConditionExpression: 'executionId = :eid',
            ExpressionAttributeValues: { ':eid': taskId },
            Limit: 1,
          }),
        );
        // Also try the executionId query param if provided
        if (!outputQuery.Items?.length && event.queryStringParameters?.executionId) {
          outputQuery = await ddb.send(
            new QueryCommand({
              TableName: process.env.AGENT_OUTPUTS_TABLE,
              KeyConditionExpression: 'executionId = :eid',
              ExpressionAttributeValues: { ':eid': event.queryStringParameters.executionId },
              Limit: 1,
            }),
          );
        }
        const outputItem = outputQuery.Items?.[0];
        if (outputItem) {
          const s = outputItem.status;
          const mapped = s === 'completed' ? 'SUCCEEDED' : s === 'failed' ? 'FAILED' : 'RUNNING';
          return response(200, {
            status: mapped,
            executionArn: taskId,
            outputText: outputItem.outputText,
            errorMessage: outputItem.errorMessage,
          });
        }
      }
      // No terminal output recorded yet — the run is still in flight (or never
      // produced output). There is no ECS task to describe under AgentCore.
      return response(200, { status: 'RUNNING', executionArn: taskId });
    }

    // DELETE /agents/{taskId}
    if (httpMethod === 'DELETE' && taskId) {
      // Clear execution state from the graph store (both Project and Sprint nodes)
      try {
        // Clear Project node (backward compatibility). Clearing a property =
        // setting it to '' (the empty-string sentinel used throughout this store).
        const projs = await findNodes({
          label: 'Project',
          property: 'current_execution_arn',
          value: taskId,
        });
        for (const p of projs) {
          await updateNode({
            label: 'Project',
            id: p.id,
            properties: {
              current_execution_arn: '',
              current_execution_id: '',
              current_execution_status: '',
            },
          });
        }
        // Clear Sprint nodes — mark as cancelled with timestamp
        const completedAt = new Date().toISOString();
        const sprintVertices = await findNodes({
          label: 'Sprint',
          property: 'current_execution_arn',
          value: taskId,
        });
        for (const sv of sprintVertices) {
          // Update AgentRun nodes BEFORE clearing execution properties
          const { nodes: runNodes } = await getNeighbors({
            label: 'Sprint',
            id: sv.id,
            direction: 'out',
            edgeLabel: 'HAS_AGENT_RUN',
          });
          for (const run of runNodes.filter((r) => r.status === 'running')) {
            await updateNode({
              label: 'AgentRun',
              id: run.id,
              properties: { status: 'cancelled', completed_at: completedAt },
            });
          }
          // Set cancelled status and clear execution pointers
          await updateNode({
            label: 'Sprint',
            id: sv.id,
            properties: {
              current_agent_status: 'cancelled',
              agent_completed_at: completedAt,
              current_execution_arn: '',
              current_execution_id: '',
            },
          });
        }
      } catch (e) {
        console.error('Neptune cleanup on cancel failed:', e.message);
      }
      return response(200, { cancelled: true });
    }

    return response(404, { error: 'Not found' });
  } catch (err) {
    console.error('Handler error:', err);
    return response(500, { error: 'Internal server error' });
  }
};
