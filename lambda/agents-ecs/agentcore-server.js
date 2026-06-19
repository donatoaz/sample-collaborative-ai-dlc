// AgentCore Runtime entrypoint (Phase A of the ECS-to-AgentCore migration).
//
// SECURITY NOTE (for ASH/semgrep reviewers)
// -----------------------------------------------------------------------------
// This file uses `spawn` to invoke the existing per-job ACP session
// (acp-client.js) as a child process. The same suppressions that cover
// pool-worker.js apply (see `.ash/ash.yaml`): all child-process arguments come
// from server-controlled job payloads and pre-defined file paths, never from
// arbitrary HTTP-bound user input — the only HTTP caller is the AgentCore
// runtime/dispatcher, which is itself authenticated and IAM-scoped.
// -----------------------------------------------------------------------------
//
// This is the new outer loop that REPLACES the pool-worker poll loop. Where the
// pool worker polls a DynamoDB mailbox forever and runs one job at a time, this
// server implements the AgentCore container contract:
//
//   - GET  /ping        → health: "Healthy" when idle, "HealthyBusy" while a
//                         job runs. Reporting HealthyBusy keeps the AgentCore
//                         session alive for the (up to 45-minute) run without
//                         holding the /invocations connection open.
//   - POST /invocations → accept a job payload, capture the session id from the
//                         X-Amzn-Bedrock-AgentCore-Runtime-Session-Id header,
//                         start the job in the BACKGROUND, and return a small
//                         200 ack immediately (does NOT block for the whole run).
//
// JOB-RUNNER REUSE — WHY WE SPAWN workspace-runner.js AS A CHILD
// -----------------------------------------------------------------------------
// The per-job pipeline is: clone the workspace (setupWorkspace), build the phase
// prompt, drive the agent CLI over ACP (acp-client.js — graph MCP server,
// WebSocket progress, DynamoDB status writes), then push the agent's commits.
// Under the pool, pool-worker.js owns clone+prompt+push and spawns acp-client.js
// for the session. We package that EXACT sequence as workspace-runner.js (Phase
// B) and spawn it here as a child rather than require()-ing it, because
// workspace-runner.js runs its job at import time when invoked as an entrypoint,
// so it cannot be imported without side effects. The job blob is passed via the
// JOB_JSON env var; workspace-runner builds the prompt and writes its own
// AgentOutputs/Sprint/Task status exactly as the pool path does. The runner is
// injectable (see createServer) so tests can mock the session without spawning a
// real CLI.
//
// SCOPE (Phase B): the Phase A server owned only the HTTP contract + idle/busy
// state machine + spawning the SESSION (acp-client.js); workspace clone/push and
// prompt-building were deferred. This server now spawns workspace-runner.js,
// which makes the AgentCore path functionally complete (clone → prompt →
// session → push) and idempotent on resume against /mnt/workspace.
const http = require('http');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '8080', 10);
// Workspace root. The AgentCore runtime mounts session storage at
// /mnt/workspace; the ECS pool used /workspace. Default preserves ECS behavior.
const WORKSPACE_DIR = process.env.AGENT_WORKSPACE_DIR || '/workspace';
// Header carrying the AgentCore runtime session id on POST /invocations.
const SESSION_ID_HEADER = 'x-amzn-bedrock-agentcore-runtime-session-id';
// Path to the per-job workspace runner (clone → prompt → acp-client → push),
// vendored into the image at /opt/acp-client.
const WORKSPACE_RUNNER_PATH =
  process.env.WORKSPACE_RUNNER_PATH || '/opt/acp-client/workspace-runner.js';

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Default job runner — spawn workspace-runner.js as a child with the job blob.
//
// workspace-runner.js owns the full per-job lifecycle (clone the workspace →
// build the phase prompt → spawn acp-client.js for the session → push the
// agent's commits), mirroring pool-worker.js. The job blob is passed as JSON via
// the JOB_JSON env var (the runner reads it when run as an entrypoint).
// Resolves on child exit; never rejects (a job failure must not crash the
// server — see processJob).
// ---------------------------------------------------------------------------
function spawnAcpSession(job) {
  return new Promise((resolve) => {
    const childEnv = {
      ...process.env,
      AGENT_WORKSPACE_DIR: WORKSPACE_DIR,
      // The runner reads the entire job blob from JOB_JSON and derives the
      // child env / prompt itself, so the env contract lives in one place.
      JOB_JSON: JSON.stringify(job),
      // The session id is also surfaced directly so the runner / graph MCP
      // server can correlate work to the AgentCore session on resume.
      AGENTCORE_SESSION_ID: job.sessionId || '',
    };

    console.log(
      `[agentcore] Starting workspace-runner child execution=${job.executionId} cli=${job.agentCli} model=${job.agentModel || 'driver-default'} session=${job.sessionId || 'none'}`,
    );

    const child = spawn('node', [WORKSPACE_RUNNER_PATH], {
      cwd: WORKSPACE_DIR,
      env: childEnv,
      stdio: 'inherit',
    });

    child.on('exit', (code) => resolve({ exitCode: code || 0 }));
    child.on('error', (err) => {
      console.error('[agentcore] workspace-runner child error:', err.message);
      resolve({ exitCode: 1 });
    });
  });
}

// ---------------------------------------------------------------------------
// Server factory. `runner(job)` is the injectable job-runner (default:
// spawnAcpSession); tests pass a mock so the session is hermetic and fast.
// ---------------------------------------------------------------------------
function createServer({ runner = spawnAcpSession } = {}) {
  // Module-level (per-container) state machine. AgentCore = one session per
  // container; we therefore process exactly ONE job at a time.
  const state = { busy: false, lastUpdate: nowSeconds() };

  function setState(busy) {
    state.busy = busy;
    state.lastUpdate = nowSeconds();
  }

  // Run one job to completion in the background, then return to idle. Wrapped so
  // that NO job failure (runner rejection or thrown error) can crash the server
  // process or strand the state machine in "busy" — /ping always recovers.
  async function processJob(job) {
    try {
      const result = await runner(job);
      console.log(
        `[agentcore] Job done execution=${job.executionId} exit=${result?.exitCode ?? 'unknown'}`,
      );
    } catch (err) {
      console.error(
        `[agentcore] Job failed execution=${job.executionId}: ${err && err.message ? err.message : err}`,
      );
    } finally {
      setState(false);
    }
  }

  function sendJson(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(payload);
  }

  function handlePing(res) {
    sendJson(res, 200, {
      status: state.busy ? 'HealthyBusy' : 'Healthy',
      time_of_last_update: state.lastUpdate,
    });
  }

  function handleInvocations(req, res) {
    // Defensive concurrency guard: AgentCore runs one session per container and
    // the dispatcher holds a per-sprint lock, so a second invocation while busy
    // should never happen — but if it does, reject it rather than clobber the
    // in-flight job.
    if (state.busy) {
      sendJson(res, 409, { status: 'busy', error: 'A job is already running in this session' });
      return;
    }

    const sessionId = req.headers[SESSION_ID_HEADER] || '';

    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let job;
      try {
        job = raw ? JSON.parse(raw) : {};
      } catch (err) {
        sendJson(res, 400, { status: 'error', error: `Invalid JSON payload: ${err.message}` });
        return;
      }

      // Capture the session id and make it available to the job (resume needs it).
      job.sessionId = sessionId;
      console.log(
        `[agentcore] Accepted invocation execution=${job.executionId || 'unknown'} session=${sessionId || 'none'}`,
      );

      // Go busy and kick off the job WITHOUT awaiting — the response must return
      // promptly while the agent works in the background (HealthyBusy keeps the
      // AgentCore session alive).
      setState(true);
      processJob(job);

      sendJson(res, 200, { status: 'accepted', executionId: job.executionId || null });
    });
    req.on('error', (err) => {
      console.error('[agentcore] Request stream error:', err.message);
      // The request failed before we started the job; stay idle.
      sendJson(res, 400, { status: 'error', error: 'Request stream error' });
    });
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/ping') {
      handlePing(res);
      return;
    }
    if (req.method === 'POST' && req.url === '/invocations') {
      handleInvocations(req, res);
      return;
    }
    sendJson(res, 404, { status: 'error', error: 'Not found' });
  });

  // Expose state for tests/observability without going through HTTP.
  server.getState = () => ({ ...state });
  return server;
}

// Only start listening when run directly (not when imported by tests).
if (require.main === module) {
  // Prevent an unhandled exception/rejection from killing the container while a
  // session is active — mirrors pool-worker.js's resilience posture.
  process.on('uncaughtException', (err) => {
    console.error('[agentcore] UNCAUGHT EXCEPTION (process kept alive):', err.message);
    console.error(err.stack);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[agentcore] UNHANDLED REJECTION (process kept alive):', reason);
  });

  const server = createServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[agentcore] Listening on 0.0.0.0:${PORT} (workspace=${WORKSPACE_DIR})`);
  });
}

module.exports = { createServer, spawnAcpSession };
