import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// The agents lambda is CommonJS and pulls in 6 ./shared/* modules plus the ECS /
// SQS SDK clients, none of which resolve in the test sandbox (deps are installed
// at deploy via npm_requirements; ./shared is copied in by terraform). So — like
// the other CJS entrypoints in this repo (see lambda/agents-ecs/test) — the
// Phase C dispatch-mode wiring is pinned at the source level. This guards the
// two invariants that matter for the migration:
//   1. AGENT_DISPATCH_MODE=agentcore enqueues the (identical) job and skips the
//      ECS warm-pool machinery.
//   2. The 'ecs' (default) path is unchanged — the pool functions still exist.
const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

describe('agents producer — AGENT_DISPATCH_MODE wiring', () => {
  it('reads AGENT_DISPATCH_MODE defaulting to ecs', () => {
    expect(src).toMatch(
      /AGENT_DISPATCH_MODE\s*=\s*process\.env\.AGENT_DISPATCH_MODE\s*\|\|\s*'ecs'/,
    );
  });

  it('defines enqueueJob using the SQS SendMessageCommand', () => {
    expect(src).toContain(
      "const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs')",
    );
    expect(src).toMatch(/async function enqueueJob\(job\)/);
  });

  it('serializes per sprint (MessageGroupId) and dedupes per execution (MessageDeduplicationId)', () => {
    const enqueue = src.slice(
      src.indexOf('async function enqueueJob('),
      src.indexOf('// --- Task Pool Logic ---'),
    );
    expect(enqueue).toMatch(/MessageGroupId:\s*job\.sprintId/);
    expect(enqueue).toMatch(/MessageDeduplicationId:\s*job\.executionId/);
    expect(enqueue).toMatch(/QueueUrl:\s*AGENT_JOBS_QUEUE_URL/);
  });

  it('the agentcore branch enqueues the job and skips the pool machinery', () => {
    // The agentcore branch must call enqueueJob and NOT fall into findIdleWorkers
    // / launchPoolWorker (those run only in the else/ecs path).
    const dispatch = src.slice(
      src.indexOf("if (AGENT_DISPATCH_MODE === 'agentcore')"),
      src.indexOf('ensurePoolSize().catch(() => {});'),
    );
    expect(dispatch).toMatch(/await enqueueJob\(job\)/);
    expect(dispatch).toMatch(/taskArn = executionId/);
    // The pool calls live in the else block, after the agentcore branch closes.
    expect(dispatch).toMatch(/} else {/);
    expect(dispatch.indexOf('await enqueueJob(job)')).toBeLessThan(dispatch.indexOf('} else {'));
  });

  it('keeps the ECS warm-pool functions intact for the flag-off path / Phase E', () => {
    // The constraint is additive: none of these may be removed in Phase C.
    for (const fn of [
      'async function findIdleWorkers(',
      'async function assignJobToWorker(',
      'async function launchPoolWorker(',
      'async function ensurePoolSize(',
    ]) {
      expect(src).toContain(fn);
    }
    // The ECS RunTask path is preserved.
    expect(src).toMatch(/new RunTaskCommand\(/);
  });

  it('builds the job blob identically regardless of dispatch mode', () => {
    // The job object is constructed once, before the dispatch branch — so both
    // paths send byte-identical blobs.
    expect(src.indexOf('const job = {')).toBeLessThan(
      src.indexOf("if (AGENT_DISPATCH_MODE === 'agentcore')"),
    );
  });
});
