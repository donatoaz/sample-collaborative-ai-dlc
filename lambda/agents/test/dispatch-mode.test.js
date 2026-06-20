import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// The agents lambda is CommonJS and pulls in 6 ./shared/* modules plus the SQS /
// DynamoDB SDK clients, none of which resolve in the test sandbox (deps are
// installed at deploy via npm_requirements; ./shared is copied in by terraform).
// So — like the other CJS entrypoints in this repo (see lambda/agents-ecs/test) —
// the dispatch wiring is pinned at the source level. Phase E decommissioned the
// ECS warm pool: dispatch is now AgentCore-only (enqueue to the FIFO queue), and
// the pool admin endpoints became serverless no-ops. These tests guard that the
// pool path is gone and that the endpoints the frontend still calls don't error.
const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

describe('agents producer — AgentCore-only dispatch (Phase E)', () => {
  it('defines enqueueJob using the SQS SendMessageCommand', () => {
    expect(src).toContain(
      "const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs')",
    );
    expect(src).toMatch(/async function enqueueJob\(job\)/);
  });

  it('serializes per sprint (MessageGroupId) and dedupes per execution (MessageDeduplicationId)', () => {
    const enqueue = src.slice(
      src.indexOf('async function enqueueJob('),
      src.indexOf('async function enqueueJob(') + 600,
    );
    expect(enqueue).toMatch(/MessageGroupId:\s*job\.sprintId/);
    expect(enqueue).toMatch(/MessageDeduplicationId:\s*job\.executionId/);
    expect(enqueue).toMatch(/QueueUrl:\s*AGENT_JOBS_QUEUE_URL/);
  });

  it('dispatch unconditionally enqueues the job (no dispatch-mode branch, no pool fallback)', () => {
    // The single dispatch path is: build the job, enqueueJob, taskArn = executionId.
    expect(src).toMatch(/await enqueueJob\(job\)/);
    expect(src).toMatch(/const taskArn = executionId/);
    // No mode gate and no pool fallback remain.
    expect(src).not.toMatch(/AGENT_DISPATCH_MODE/);
    expect(src).not.toMatch(/} else {[\s\S]*findIdleWorkers/);
  });

  it('builds the job blob before dispatching it', () => {
    expect(src.indexOf('const job = {')).toBeLessThan(src.indexOf('await enqueueJob(job)'));
  });

  it('removes the ECS warm-pool machinery and the RunTask path', () => {
    // None of the pool functions or the ECS client/RunTask path may survive.
    for (const dead of [
      'findIdleWorkers',
      'assignJobToWorker',
      'launchPoolWorker',
      'ensurePoolSize',
      'cleanupStaleWorkers',
      'getTaskStatus',
      'collectWorkerAuthError',
      'POOL_TABLE',
      'RunTaskCommand',
      'ECSClient',
    ]) {
      expect(src).not.toContain(dead);
    }
  });

  it('GET /agents/capabilities returns the static AgentCore CLI list', () => {
    // No live pool to scan — capabilities are the CLIs baked into the image.
    expect(src).toMatch(/const AGENTCORE_CLIS = \['claude', 'opencode', 'kiro'\]/);
    const cap = src.slice(
      src.indexOf("path.endsWith('/capabilities')"),
      src.indexOf("path.endsWith('/capabilities')") + 300,
    );
    expect(cap).toMatch(/available:\s*\[\.\.\.AGENTCORE_CLIS\]/);
    expect(cap).toMatch(/runtimeModelOverride:\s*RUNTIME_MODEL_OVERRIDE/);
  });

  it('GET /agents/pool returns an empty serverless pool (200, never 500)', () => {
    const pool = src.slice(
      src.indexOf("path.endsWith('/pool') && !workerId"),
      src.indexOf("path.endsWith('/pool') && !workerId") + 200,
    );
    expect(pool).toMatch(/workers:\s*\[\]/);
    expect(pool).toMatch(/currentVersion:\s*'agentcore'/);
    expect(pool).toMatch(/poolSize:\s*0/);
  });

  it('pool warm/recycle/delete are 200 no-ops (the Admin page must not error)', () => {
    const noop = src.slice(
      src.indexOf("(path.endsWith('/pool/warm')"),
      src.indexOf("(path.endsWith('/pool/warm')") + 400,
    );
    expect(noop).toMatch(/ok:\s*true/);
    expect(noop).toMatch(/AgentCore is serverless \(scale-to-zero\); no pool to manage\./);
  });
});
