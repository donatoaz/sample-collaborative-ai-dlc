import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';

const ddbMock = mockClient(DynamoDBDocumentClient);
const acMock = mockClient(BedrockAgentCoreClient);

const LOCK_TABLE = 'test-agent-locks';
const RUNTIME_ARN = 'arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/agent-XYZ';

const loadModule = async () => {
  vi.resetModules();
  return await import('../index.js');
};

const conditionalFail = () => {
  const err = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
};

const invokePayloads = () =>
  acMock.commandCalls(InvokeAgentRuntimeCommand).map((c) => {
    const input = c.args[0].input;
    return {
      runtimeSessionId: input.runtimeSessionId,
      agentRuntimeArn: input.agentRuntimeArn,
      payload: JSON.parse(new TextDecoder().decode(input.payload)),
    };
  });

const sqsEvent = (jobs) => ({
  Records: jobs.map((job, i) => ({
    messageId: `m-${i}`,
    body: JSON.stringify(job),
  })),
});

describe('agent-dispatcher', () => {
  beforeEach(() => {
    ddbMock.reset();
    acMock.reset();
    vi.stubEnv('AGENT_LOCK_TABLE', LOCK_TABLE);
    vi.stubEnv('AGENT_RUNTIME_ARN', RUNTIME_ARN);
    vi.stubEnv('AGENT_LOCK_TTL_SECONDS', '28800');
    vi.stubEnv('AWS_REGION', 'us-east-1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('deriveRuntimeSessionId', () => {
    it('produces a charset-valid id of at least 33 chars', async () => {
      const { deriveRuntimeSessionId } = await loadModule();
      const id = deriveRuntimeSessionId('s1'); // short sprintId -> padded
      expect(id.length).toBeGreaterThanOrEqual(33);
      expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9-_]*$/);
    });

    it('is stable for the same sprintId (initial run == resume)', async () => {
      const { deriveRuntimeSessionId } = await loadModule();
      expect(deriveRuntimeSessionId('sprint-123')).toBe(deriveRuntimeSessionId('sprint-123'));
    });

    it('differs across sprintIds', async () => {
      const { deriveRuntimeSessionId } = await loadModule();
      expect(deriveRuntimeSessionId('a')).not.toBe(deriveRuntimeSessionId('b'));
    });

    it('keeps a long sprintId without padding but stays charset-valid', async () => {
      const { deriveRuntimeSessionId } = await loadModule();
      const id = deriveRuntimeSessionId('sprint-1718800000000-abcd1234');
      expect(id).toBe('sprint-sprint-1718800000000-abcd1234');
      expect(id.length).toBeGreaterThanOrEqual(33);
      expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9-_]*$/);
    });

    it('sanitizes stray characters in the sprintId', async () => {
      const { deriveRuntimeSessionId } = await loadModule();
      const id = deriveRuntimeSessionId('sprint/weird id!');
      expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9-_]*$/);
    });
  });

  describe('new-job (SQS) path', () => {
    it('acquires the lock and invokes the runtime when free', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      acMock.on(InvokeAgentRuntimeCommand).resolves({});

      const { handler } = await loadModule();
      const res = await handler(sqsEvent([{ sprintId: 'sprint-1', executionId: 'exec-1' }]));

      expect(res).toEqual({ batchItemFailures: [] });
      expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 1);
      const [call] = invokePayloads();
      expect(call.agentRuntimeArn).toBe(RUNTIME_ARN);
      expect(call.payload.executionId).toBe('exec-1');
      expect(call.runtimeSessionId.length).toBeGreaterThanOrEqual(33);
    });

    it('writes the lock with status=running and a ttl', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      acMock.on(InvokeAgentRuntimeCommand).resolves({});

      const { handler } = await loadModule();
      await handler(sqsEvent([{ sprintId: 'sprint-1', executionId: 'exec-1' }]));

      const lockCall = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(lockCall.TableName).toBe(LOCK_TABLE);
      expect(lockCall.Key).toEqual({ sprintId: 'sprint-1' });
      expect(lockCall.ExpressionAttributeValues[':running']).toBe('running');
      expect(lockCall.ExpressionAttributeValues[':ttl']).toBeGreaterThan(
        Math.floor(Date.now() / 1000),
      );
      // Condition allows acquire when absent, released, OR stale.
      expect(lockCall.ConditionExpression).toContain('attribute_not_exists');
      expect(lockCall.ConditionExpression).toContain('#ttl < :nowSec');
    });

    it('returns a batchItemFailure and does NOT invoke when the lock is held', async () => {
      ddbMock.on(UpdateCommand).rejects(conditionalFail());

      const { handler } = await loadModule();
      const res = await handler(sqsEvent([{ sprintId: 'sprint-1', executionId: 'exec-1' }]));

      expect(res).toEqual({ batchItemFailures: [{ itemIdentifier: 'm-0' }] });
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 0);
    });

    it('takes over a stale lock (conditional write succeeds) and invokes', async () => {
      // Stale-takeover is expressed by the condition (ttl < now); from the
      // dispatcher's view the conditional UpdateItem simply succeeds.
      ddbMock.on(UpdateCommand).resolves({});
      acMock.on(InvokeAgentRuntimeCommand).resolves({});

      const { handler } = await loadModule();
      const res = await handler(sqsEvent([{ sprintId: 'sprint-stale', executionId: 'exec-2' }]));

      expect(res).toEqual({ batchItemFailures: [] });
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 1);
    });

    it('only the held message is retried in a mixed batch', async () => {
      ddbMock
        .on(UpdateCommand, { Key: { sprintId: 'sprint-free' } })
        .resolves({})
        .on(UpdateCommand, { Key: { sprintId: 'sprint-busy' } })
        .rejects(conditionalFail());
      acMock.on(InvokeAgentRuntimeCommand).resolves({});

      const { handler } = await loadModule();
      const res = await handler(
        sqsEvent([
          { sprintId: 'sprint-free', executionId: 'exec-a' },
          { sprintId: 'sprint-busy', executionId: 'exec-b' },
        ]),
      );

      expect(res.batchItemFailures).toEqual([{ itemIdentifier: 'm-1' }]);
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 1);
    });

    it('redelivers the message when InvokeAgentRuntime fails', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      acMock.on(InvokeAgentRuntimeCommand).rejects(new Error('throttled'));

      const { handler } = await loadModule();
      const res = await handler(sqsEvent([{ sprintId: 'sprint-1', executionId: 'exec-1' }]));

      expect(res.batchItemFailures).toEqual([{ itemIdentifier: 'm-0' }]);
    });

    it('drops (does not retry) a job with no sprintId', async () => {
      const { handler } = await loadModule();
      const res = await handler(sqsEvent([{ executionId: 'exec-1' }]));

      expect(res).toEqual({ batchItemFailures: [] });
      expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 0);
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 0);
    });

    it('drops an unparseable record without retrying', async () => {
      const { handler } = await loadModule();
      const res = await handler({ Records: [{ messageId: 'm-0', body: 'not json{' }] });

      expect(res).toEqual({ batchItemFailures: [] });
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 0);
    });
  });

  describe('resume path', () => {
    it('refreshes the lock and invokes the SAME runtimeSessionId as the new-job path', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      acMock.on(InvokeAgentRuntimeCommand).resolves({});

      const { handler, deriveRuntimeSessionId } = await loadModule();
      const res = await handler({ resume: true, sprintId: 'sprint-7', executionId: 'exec-9' });

      expect(res.resumed).toBe(true);
      expect(res.runtimeSessionId).toBe(deriveRuntimeSessionId('sprint-7'));
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 1);
      // Resume refreshes the lock unconditionally (no ConditionExpression).
      const lockCall = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(lockCall.ConditionExpression).toBeUndefined();
      expect(lockCall.ExpressionAttributeValues[':running']).toBe('running');
    });

    it('does nothing useful when resume has no sprintId', async () => {
      const { handler } = await loadModule();
      const res = await handler({ resume: true });

      expect(res.resumed).toBe(false);
      expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 0);
    });
  });

  it('fails the message when AGENT_RUNTIME_ARN is unset (pre-Phase-D)', async () => {
    vi.stubEnv('AGENT_RUNTIME_ARN', '');
    ddbMock.on(UpdateCommand).resolves({});

    const { handler } = await loadModule();
    const res = await handler({
      Records: [
        { messageId: 'm-0', body: JSON.stringify({ sprintId: 'sprint-1', executionId: 'e' }) },
      ],
    });

    expect(res.batchItemFailures).toEqual([{ itemIdentifier: 'm-0' }]);
    expect(acMock).toHaveReceivedCommandTimes(InvokeAgentRuntimeCommand, 0);
  });
});
