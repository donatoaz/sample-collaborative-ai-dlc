import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// answer-question.js is CommonJS and requires ./shared/graph-ddb plus the SFN /
// Lambda SDK clients, none resolvable in the test sandbox (deps installed at
// deploy; ./shared copied by terraform). Following the repo's convention for
// these CJS entrypoints (lambda/agents-ecs/test), the Phase C resume-trigger
// wiring is pinned at the source level.
const src = readFileSync(new URL('../answer-question.js', import.meta.url), 'utf8');

describe('answer-question — AGENT_DISPATCH_MODE resume trigger', () => {
  it('reads AGENT_DISPATCH_MODE defaulting to ecs', () => {
    expect(src).toMatch(
      /AGENT_DISPATCH_MODE\s*=\s*process\.env\.AGENT_DISPATCH_MODE\s*\|\|\s*'ecs'/,
    );
  });

  it('imports the Lambda client + InvokeCommand for the async resume invoke', () => {
    expect(src).toContain(
      "const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda')",
    );
  });

  it('invokes the dispatcher asynchronously (Event) with a resume payload only in agentcore mode', () => {
    const block = src.slice(
      src.indexOf('// AgentCore resume trigger (Phase C)'),
      src.indexOf('if (question.Item.taskToken) {'),
    );
    // Gate: only fires when mode is agentcore AND a dispatcher name is set.
    expect(block).toMatch(/AGENT_DISPATCH_MODE === 'agentcore'/);
    expect(block).toMatch(/AGENT_DISPATCHER_LAMBDA_NAME/);
    // Async fire-and-forget — InvocationType 'Event' (never blocks the answer).
    expect(block).toMatch(/InvocationType:\s*'Event'/);
    expect(block).toMatch(/resume:\s*true/);
    expect(block).toMatch(/sprintId:\s*question\.Item\.sprintId/);
  });

  it('leaves the ecs (default) path unchanged — no new invoke when flag is off', () => {
    // The invoke is strictly guarded behind the agentcore check, so when the
    // flag is 'ecs' (default) the dispatcher is never called. The SFN task-token
    // resume (the pre-existing ECS/SFN path) is preserved unconditionally.
    expect(src).toMatch(/if \(question\.Item\.taskToken\) \{/);
    expect(src).toMatch(/new SendTaskSuccessCommand\(/);
    // The new invoke is inside the agentcore guard, not above it.
    expect(src.indexOf("AGENT_DISPATCH_MODE === 'agentcore'")).toBeLessThan(
      src.indexOf('new InvokeCommand('),
    );
  });
});
