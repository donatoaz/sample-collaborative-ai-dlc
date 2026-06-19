// Agent Dispatcher Lambda — Phase C of the ECS warm pool -> Bedrock AgentCore
// migration (see docs/concepts/agent-compute-migration.md).
//
// This lambda is the dispatch layer for the AgentCore path. It has two entry
// paths, distinguished by the event shape:
//
//   1. New-job  — an SQS event (`event.Records`) from the FIFO jobs queue. The
//      producer (agents lambda) enqueues a job blob with MessageGroupId =
//      sprintId. For each record we acquire a per-sprint dispatch lock and then
//      InvokeAgentRuntime. If the lock is already held (a job for the same
//      sprint is still running), we return the message as a batchItemFailure so
//      SQS redelivers it with backoff instead of double-dispatching.
//
//   2. Resume   — a direct (async) invoke from the answer-question lambda when a
//      human answers a question: `{ resume: true, sprintId, executionId, ... }`.
//      The asking agent has already torn down, so this re-invokes the SAME
//      runtimeSessionId against the persisted /mnt/workspace. Resume is
//      inherently safe, but we still refresh the lock to 'running' so a
//      concurrent new-job for the sprint cannot double-dispatch.
//
// Lock release is the agent's responsibility: when AGENT_DISPATCH_MODE=agentcore
// the agent's completion/teardown path (acp-client saveStatus / pool-worker)
// clears the lock so the next queued job for the sprint can dispatch. This phase
// does NOT wire that release (it is a Phase B/E wiring point — see the doc). To
// self-heal a missed release, the lock carries a TTL and is treated as STALE
// once expired; a stale lock can be taken over by a new dispatch.

import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION || 'us-east-1' });

const LOCK_TABLE = process.env.AGENT_LOCK_TABLE || '';
const AGENT_RUNTIME_ARN = process.env.AGENT_RUNTIME_ARN || '';
// Default 8h (28800s) to match the AgentCore 8-hour run ceiling: a lock should
// only be considered stale once a run could not still legitimately be holding
// it. See lifecycle_configuration.max_lifetime in the Phase D runtime resource.
const LOCK_TTL_SECONDS = parseInt(process.env.AGENT_LOCK_TTL_SECONDS || '28800', 10);

// runtimeSessionId derivation
// ---------------------------------------------------------------------------
// AgentCore requires runtimeSessionId to be 33..256 chars, matching the pattern
// [a-zA-Z0-9][a-zA-Z0-9-_]*. It must be DETERMINISTIC per sprint so that the
// initial run and every post-answer resume route to the same session (and thus
// the same /mnt/workspace).
//
// Scheme: `sprint-<sprintId>` then, if that is shorter than 33 chars, append
// `-<sha256(sprintId) hex>` and truncate to 64 chars. The sha suffix is pure
// hex (charset-safe) and deterministic, so the result is stable per sprintId,
// always >= 33 chars, and within the allowed charset. sprintId itself is a
// server-generated id (`sprint-<ts>-<rand>` / similar) already in the charset;
// we additionally sanitize any stray char to `-` defensively.
const SESSION_MIN_LEN = 33;
const SESSION_MAX_LEN = 256;

export function deriveRuntimeSessionId(sprintId) {
  if (!sprintId) throw new Error('deriveRuntimeSessionId: sprintId is required');
  const safe = String(sprintId).replace(/[^a-zA-Z0-9-_]/g, '-');
  let id = `sprint-${safe}`;
  if (id.length < SESSION_MIN_LEN) {
    const hex = createHash('sha256').update(String(sprintId)).digest('hex');
    id = `${id}-${hex}`.slice(0, 64);
  }
  // Guard the upper bound (sprintIds are short in practice, but stay defensive).
  if (id.length > SESSION_MAX_LEN) id = id.slice(0, SESSION_MAX_LEN);
  // The pattern requires the first char to be alphanumeric; `sprint-` satisfies
  // that, but if a caller-sanitized id ever starts with `-`/`_`, prefix an `s`.
  if (!/^[a-zA-Z0-9]/.test(id)) id = `s${id}`.slice(0, SESSION_MAX_LEN);
  return id;
}

// Acquire (or take over a stale) per-sprint lock with a single conditional
// UpdateItem. The condition succeeds when ANY of:
//   - no lock item exists yet (attribute_not_exists), OR
//   - the lock is not 'running' (a clean release), OR
//   - the lock's ttl has expired (stale — a release was missed; self-heal).
// On success we (re)write status='running' + the new owner + a fresh ttl.
// Returns true if acquired, false if the lock is held by a live run.
async function acquireLock({ sprintId, executionId }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = nowSec + LOCK_TTL_SECONDS;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: LOCK_TABLE,
        Key: { sprintId },
        UpdateExpression: 'SET #s = :running, executionId = :eid, lockedAt = :now, #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(sprintId) OR #s <> :running OR #ttl < :nowSec',
        ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':running': 'running',
          ':eid': executionId || '',
          ':now': Date.now(),
          ':ttl': ttl,
          ':nowSec': nowSec,
        },
      }),
    );
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

async function invokeRuntime({ sprintId, payload }) {
  if (!AGENT_RUNTIME_ARN) {
    // AGENT_RUNTIME_ARN is populated in Phase D (the AgentCore runtime resource
    // does not exist yet). Until then, fail loudly rather than silently drop the
    // job — the SQS redelivery / DLQ surfaces the misconfiguration.
    throw new Error('AGENT_RUNTIME_ARN is not set — cannot InvokeAgentRuntime (Phase D wiring)');
  }
  const runtimeSessionId = deriveRuntimeSessionId(sprintId);
  await agentcore.send(
    new InvokeAgentRuntimeCommand({
      agentRuntimeArn: AGENT_RUNTIME_ARN,
      runtimeSessionId,
      contentType: 'application/json',
      accept: 'application/json',
      payload: new TextEncoder().encode(JSON.stringify(payload)),
    }),
  );
  return runtimeSessionId;
}

// Resume path: refresh the lock to 'running' (unconditionally — the asking agent
// has already exited, so nothing is running) and re-invoke the same session.
async function handleResume(event) {
  const { sprintId, executionId } = event;
  if (!sprintId) {
    console.error('[dispatcher] resume event missing sprintId');
    return { resumed: false, reason: 'missing sprintId' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  await ddb.send(
    new UpdateCommand({
      TableName: LOCK_TABLE,
      Key: { sprintId },
      UpdateExpression: 'SET #s = :running, executionId = :eid, lockedAt = :now, #ttl = :ttl',
      ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':running': 'running',
        ':eid': executionId || '',
        ':now': Date.now(),
        ':ttl': nowSec + LOCK_TTL_SECONDS,
      },
    }),
  );
  const runtimeSessionId = await invokeRuntime({ sprintId, payload: event });
  console.log(
    `[dispatcher] resumed sprint=${sprintId} execution=${executionId || ''} session=${runtimeSessionId}`,
  );
  return { resumed: true, runtimeSessionId };
}

// New-job path: per record, acquire the lock then invoke. Held locks become
// batchItemFailures so only those messages are redelivered (the event source
// mapping is configured with ReportBatchItemFailures).
async function handleSqs(event) {
  const batchItemFailures = [];
  for (const record of event.Records) {
    let job;
    try {
      job = JSON.parse(record.body);
    } catch (err) {
      // A malformed body can never succeed on redelivery — drop it (do NOT add
      // to batchItemFailures) so it goes to the DLQ via maxReceiveCount instead
      // of poisoning the queue forever.
      console.error('[dispatcher] dropping unparseable SQS record:', err.message);
      continue;
    }
    const { sprintId, executionId } = job;
    if (!sprintId) {
      console.error('[dispatcher] dropping job with no sprintId:', executionId || '(none)');
      continue;
    }
    try {
      const acquired = await acquireLock({ sprintId, executionId });
      if (!acquired) {
        // A run for this sprint is already in flight — redeliver this message so
        // it dispatches once the lock is released (or its TTL goes stale).
        console.log(
          `[dispatcher] lock held for sprint=${sprintId}; deferring execution=${executionId || ''}`,
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }
      const runtimeSessionId = await invokeRuntime({ sprintId, payload: job });
      console.log(
        `[dispatcher] dispatched sprint=${sprintId} execution=${executionId || ''} session=${runtimeSessionId}`,
      );
    } catch (err) {
      // Lock-write or invoke failure: redeliver this one message (the others in
      // the batch may have already dispatched, so partial-batch keeps them).
      console.error(
        `[dispatcher] dispatch failed for sprint=${sprintId} execution=${executionId || ''}:`,
        err.message,
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}

export const handler = async (event) => {
  if (event && event.resume === true) {
    return handleResume(event);
  }
  if (event && Array.isArray(event.Records)) {
    return handleSqs(event);
  }
  console.error('[dispatcher] unrecognized event shape:', JSON.stringify(event));
  return { batchItemFailures: [] };
};
