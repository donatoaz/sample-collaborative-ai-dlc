import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, ScanCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';

// The purge handler now empties the DynamoDB graph table (Scan + BatchWrite
// delete) instead of dropping the Neptune graph, so this exercises the
// DynamoDBDocumentClient via aws-sdk-client-mock (matching lambda/ws-connection).

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = 'test-graph';

const loadHandler = async () => {
  vi.resetModules();
  return (await import('../index.js')).handler;
};

// A key item the way Scan(ProjectionExpression: 'scopeId, sortKey') returns it.
const keyItem = (i) => ({ scopeId: `SPRINT#s${i}`, sortKey: `NODE#Task#t${i}` });

describe('purge-neptune handler', () => {
  beforeEach(() => {
    ddbMock.reset();
    vi.stubEnv('GRAPH_TABLE', TABLE);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 500 when GRAPH_TABLE is not configured', async () => {
    vi.stubEnv('GRAPH_TABLE', undefined);
    const handler = await loadHandler();
    const res = await handler();
    expect(res.statusCode).toBe(500);
    expect(res.error).toContain('GRAPH_TABLE');
  });

  it('returns 200 with dropped: 0 on an empty table', async () => {
    ddbMock.on(ScanCommand).resolves({ Items: [] });

    const handler = await loadHandler();
    const res = await handler();
    expect(res).toEqual({ statusCode: 200, dropped: 0 });
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
  });

  it('batch-deletes every item and reports the count', async () => {
    const items = Array.from({ length: 5 }, (_, i) => keyItem(i));
    ddbMock.on(ScanCommand).resolves({ Items: items });
    ddbMock.on(BatchWriteCommand).resolves({});

    const handler = await loadHandler();
    const res = await handler();
    expect(res).toEqual({ statusCode: 200, dropped: 5 });

    // One BatchWrite (5 < 25 per batch), keyed by the scan's projected keys.
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
    const requests = ddbMock.commandCalls(BatchWriteCommand)[0].args[0].input.RequestItems[TABLE];
    expect(requests).toHaveLength(5);
    expect(requests[0].DeleteRequest.Key).toEqual(keyItem(0));
  });

  it('chunks deletes into batches of 25 (BatchWriteItem limit)', async () => {
    const items = Array.from({ length: 30 }, (_, i) => keyItem(i));
    ddbMock.on(ScanCommand).resolves({ Items: items });
    ddbMock.on(BatchWriteCommand).resolves({});

    const handler = await loadHandler();
    const res = await handler();
    expect(res).toEqual({ statusCode: 200, dropped: 30 });
    // 30 items -> two batches (25 + 5).
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(2);
    expect(
      ddbMock.commandCalls(BatchWriteCommand)[0].args[0].input.RequestItems[TABLE],
    ).toHaveLength(25);
    expect(
      ddbMock.commandCalls(BatchWriteCommand)[1].args[0].input.RequestItems[TABLE],
    ).toHaveLength(5);
  });

  it('follows the Scan pagination cursor across pages', async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({ Items: [keyItem(0)], LastEvaluatedKey: keyItem(0) })
      .resolvesOnce({ Items: [keyItem(1)] });
    ddbMock.on(BatchWriteCommand).resolves({});

    const handler = await loadHandler();
    const res = await handler();
    expect(res).toEqual({ statusCode: 200, dropped: 2 });
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2);
    // Second scan carried the cursor from page one.
    expect(ddbMock.commandCalls(ScanCommand)[1].args[0].input.ExclusiveStartKey).toEqual(
      keyItem(0),
    );
  });
});
