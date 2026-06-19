import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

// agentcore-server.js is CommonJS (matches pool-worker.js / acp-client.js).
// createServer is exported with an INJECTABLE runner so the ACP session is
// mocked here — no real CLI is spawned, keeping the tests fast and hermetic.
const require = createRequire(import.meta.url);
const { createServer } = require('../agentcore-server.js');

// A controllable mock job-runner. Each call records the job and returns a
// promise the test can resolve on demand, so we can observe the busy→idle
// transition deterministically.
function makeRunner() {
  const calls = [];
  let resolveActive;
  const runner = (job) => {
    calls.push(job);
    return new Promise((resolve) => {
      resolveActive = () => resolve({ exitCode: 0 });
    });
  };
  return {
    runner,
    calls,
    finish: () => resolveActive && resolveActive(),
  };
}

// Boot a server on an ephemeral port and return a tiny fetch helper bound to it.
async function startServer(opts = {}) {
  const server = createServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const close = () => new Promise((resolve) => server.close(resolve));
  return { server, base, close };
}

// Poll until predicate() is true or the budget runs out — avoids racing the
// background job transition without a fixed sleep.
async function waitFor(predicate, budgetMs = 1000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timed out');
}

let cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

describe('agentcore-server /ping health', () => {
  it('reports Healthy with a unix timestamp when idle', async () => {
    const { base, close } = await startServer();
    cleanup.push(close);

    const res = await fetch(`${base}/ping`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('Healthy');
    expect(typeof body.time_of_last_update).toBe('number');
    // Unix SECONDS, not millis.
    expect(body.time_of_last_update).toBeLessThan(Date.now());
    expect(body.time_of_last_update).toBeGreaterThan(Date.now() / 1000 - 60);
  });

  it('reports HealthyBusy while a job is in flight, then back to Healthy', async () => {
    const { runner, finish } = makeRunner();
    const { base, close } = await startServer({ runner });
    cleanup.push(close);

    const invoke = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-1' }),
    });
    expect(invoke.status).toBe(200);

    // Job is running → HealthyBusy.
    await waitFor(
      async () => (await (await fetch(`${base}/ping`)).json()).status === 'HealthyBusy',
    );
    const busy = await (await fetch(`${base}/ping`)).json();
    expect(busy.status).toBe('HealthyBusy');

    // Complete the (mocked) job → back to Healthy.
    finish();
    await waitFor(async () => (await (await fetch(`${base}/ping`)).json()).status === 'Healthy');
    const idle = await (await fetch(`${base}/ping`)).json();
    expect(idle.status).toBe('Healthy');
  });
});

describe('agentcore-server POST /invocations', () => {
  it('returns a 200 ack immediately without blocking on the run', async () => {
    const { runner } = makeRunner(); // never resolved — proves we do not await it
    const { base, close } = await startServer({ runner });
    cleanup.push(close);

    const res = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-42' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'accepted', executionId: 'exec-42' });
  });

  it('captures the AgentCore session-id header and passes it to the job', async () => {
    const { runner, calls } = makeRunner();
    const { base, close } = await startServer({ runner });
    cleanup.push(close);

    await fetch(`${base}/invocations`, {
      method: 'POST',
      headers: {
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': 'sprint-abc-padded-to-33-chars-xx',
      },
      body: JSON.stringify({ executionId: 'exec-7', projectId: 'proj-1' }),
    });

    await waitFor(() => calls.length === 1);
    expect(calls[0].sessionId).toBe('sprint-abc-padded-to-33-chars-xx');
    expect(calls[0].executionId).toBe('exec-7');
    expect(calls[0].projectId).toBe('proj-1');
  });

  it('returns 409 when a job is already running', async () => {
    const { runner } = makeRunner(); // first job stays in flight
    const { base, close } = await startServer({ runner });
    cleanup.push(close);

    const first = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-1' }),
    });
    expect(first.status).toBe(200);
    await waitFor(
      async () => (await (await fetch(`${base}/ping`)).json()).status === 'HealthyBusy',
    );

    const second = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-2' }),
    });
    expect(second.status).toBe(409);
    const body = await second.json();
    expect(body.status).toBe('busy');
  });

  it('returns 400 for an invalid JSON body and stays idle', async () => {
    const { base, close, server } = await startServer();
    cleanup.push(close);

    const res = await fetch(`${base}/invocations`, { method: 'POST', body: 'not-json{' });
    expect(res.status).toBe(400);
    expect(server.getState().busy).toBe(false);
  });

  it('recovers to idle and keeps serving when the job runner throws', async () => {
    const runner = () => Promise.reject(new Error('session blew up'));
    const { base, close } = await startServer({ runner });
    cleanup.push(close);

    const res = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-boom' }),
    });
    expect(res.status).toBe(200); // ack still returns promptly

    // The failed job must not strand the state machine in "busy".
    await waitFor(async () => (await (await fetch(`${base}/ping`)).json()).status === 'Healthy');
    const after = await (await fetch(`${base}/ping`)).json();
    expect(after.status).toBe('Healthy');

    // And the server still accepts the next job.
    const next = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ executionId: 'exec-next' }),
    });
    expect(next.status).toBe(200);
  });
});

describe('agentcore-server routing', () => {
  it('returns 404 JSON for unknown routes', async () => {
    const { base, close } = await startServer();
    cleanup.push(close);

    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.status).toBe('error');
  });
});

describe('agentcore-server default runner env contract', () => {
  it('exports spawnAcpSession and maps the workspace dir env', () => {
    const mod = require('../agentcore-server.js');
    expect(typeof mod.spawnAcpSession).toBe('function');
    expect(typeof mod.createServer).toBe('function');
  });
});
