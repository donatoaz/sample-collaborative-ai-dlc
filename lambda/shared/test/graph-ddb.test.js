import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
  BatchWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import * as graph from '../graph-ddb.js';

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = 'test-graph';

// Build a stored node item the way addNode would.
const nodeItem = (scopeId, label, id, props = {}) => ({
  ...props,
  scopeId,
  sortKey: `NODE#${label}#${id}`,
  id,
  label,
  nodeKey: `${label}#${id}`,
  gsiLabel: label,
  gsiId: id,
});

const edgeOutItem = (scopeId, fromLabel, fromId, edgeLabel, toLabel, toId, props = {}) => ({
  ...props,
  scopeId,
  sortKey: `EOUT#${fromId}#${edgeLabel}#${toId}`,
  edgeLabel,
  fromId,
  toId,
  fromLabel,
  toLabel,
});
const edgeInItem = (scopeId, fromLabel, fromId, edgeLabel, toLabel, toId, props = {}) => ({
  ...props,
  scopeId,
  sortKey: `EIN#${toId}#${edgeLabel}#${fromId}`,
  edgeLabel,
  fromId,
  toId,
  fromLabel,
  toLabel,
});

const lastInput = (cmd) => {
  const calls = ddbMock.commandCalls(cmd);
  return calls[calls.length - 1].args[0].input;
};

describe('graph-ddb client', () => {
  beforeEach(() => {
    ddbMock.reset();
    vi.stubEnv('GRAPH_TABLE', TABLE);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('getNode', () => {
    it('queries GSI1 by nodeKey and returns a clean node (hit)', async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [nodeItem('SPRINT#s1', 'Task', 't1', { title: 'Do it', status: 'todo' })],
      });

      const node = await graph.getNode({ label: 'Task', id: 't1' });

      const input = lastInput(QueryCommand);
      expect(input.TableName).toBe(TABLE);
      expect(input.IndexName).toBe('NodeByIdIndex');
      expect(input.KeyConditionExpression).toBe('nodeKey = :nk');
      expect(input.ExpressionAttributeValues).toEqual({ ':nk': 'Task#t1' });
      // internal attrs stripped
      expect(node).toEqual({ id: 't1', label: 'Task', title: 'Do it', status: 'todo' });
    });

    it('returns null on miss', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      expect(await graph.getNode({ label: 'Task', id: 'nope' })).toBeNull();
    });
  });

  describe('listNodes', () => {
    it('queries the scope partition with begins_with NODE#<label>#', async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          nodeItem('SPRINT#s1', 'Task', 't1', { title: 'A' }),
          nodeItem('SPRINT#s1', 'Task', 't2', { title: 'B' }),
        ],
      });

      const nodes = await graph.listNodes({ sprintId: 's1', label: 'Task' });

      const input = lastInput(QueryCommand);
      expect(input.KeyConditionExpression).toBe('scopeId = :s AND begins_with(sortKey, :sk)');
      expect(input.ExpressionAttributeValues).toEqual({
        ':s': 'SPRINT#s1',
        ':sk': 'NODE#Task#',
      });
      expect(nodes).toEqual([
        { id: 't1', label: 'Task', title: 'A' },
        { id: 't2', label: 'Task', title: 'B' },
      ]);
    });

    it('accepts an explicit scopeId and a project scope', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      await graph.listNodes({ projectId: 'p1', label: 'Sprint' });
      expect(lastInput(QueryCommand).ExpressionAttributeValues).toEqual({
        ':s': 'PROJECT#p1',
        ':sk': 'NODE#Sprint#',
      });
    });
  });

  describe('findNodes', () => {
    it('queries GSI2 by label and filters by property app-side', async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          nodeItem('SPRINT#s1', 'Task', 't1', { status: 'todo' }),
          nodeItem('SPRINT#s1', 'Task', 't2', { status: 'done' }),
          nodeItem('SPRINT#s1', 'Task', 't3', { status: 'todo' }),
        ],
      });

      const nodes = await graph.findNodes({ label: 'Task', property: 'status', value: 'todo' });

      const input = lastInput(QueryCommand);
      expect(input.IndexName).toBe('NodeByLabelIndex');
      expect(input.KeyConditionExpression).toBe('gsiLabel = :l');
      expect(input.ExpressionAttributeValues).toEqual({ ':l': 'Task' });
      expect(nodes.map((n) => n.id)).toEqual(['t1', 't3']);
    });
  });

  describe('addNode', () => {
    it('puts a node item with derived keys + GSI attrs from a sprint scope', async () => {
      ddbMock.on(PutCommand).resolves({});

      const node = await graph.addNode({
        scope: { sprintId: 's1' },
        label: 'Task',
        id: 't1',
        properties: { title: 'Build', status: 'todo' },
      });

      const item = lastInput(PutCommand).Item;
      expect(item).toEqual({
        scopeId: 'SPRINT#s1',
        sortKey: 'NODE#Task#t1',
        id: 't1',
        label: 'Task',
        nodeKey: 'Task#t1',
        gsiLabel: 'Task',
        gsiId: 't1',
        title: 'Build',
        status: 'todo',
      });
      expect(node).toEqual({ id: 't1', label: 'Task', title: 'Build', status: 'todo' });
    });

    it('derives a PROJECT scope', async () => {
      ddbMock.on(PutCommand).resolves({});
      await graph.addNode({ scope: { projectId: 'p1' }, label: 'Sprint', id: 's1' });
      const item = lastInput(PutCommand).Item;
      expect(item.scopeId).toBe('PROJECT#p1');
      expect(item.sortKey).toBe('NODE#Sprint#s1');
    });
  });

  describe('addEdge', () => {
    it('batch-writes both the forward EOUT and reverse EIN items', async () => {
      ddbMock.on(BatchWriteCommand).resolves({});

      await graph.addEdge({
        scope: { sprintId: 's1' },
        edgeLabel: 'DEPENDS_ON',
        from: { label: 'Task', id: 'a' },
        to: { label: 'Task', id: 'b' },
        properties: { weight: '1' },
      });

      const items = lastInput(BatchWriteCommand).RequestItems[TABLE].map((r) => r.PutRequest.Item);
      expect(items).toHaveLength(2);

      const forward = items.find((i) => i.sortKey.startsWith('EOUT#'));
      const reverse = items.find((i) => i.sortKey.startsWith('EIN#'));

      expect(forward.sortKey).toBe('EOUT#a#DEPENDS_ON#b');
      expect(reverse.sortKey).toBe('EIN#b#DEPENDS_ON#a');
      for (const item of [forward, reverse]) {
        expect(item.scopeId).toBe('SPRINT#s1');
        expect(item.edgeLabel).toBe('DEPENDS_ON');
        expect(item.fromId).toBe('a');
        expect(item.toId).toBe('b');
        expect(item.fromLabel).toBe('Task');
        expect(item.toLabel).toBe('Task');
        expect(item.weight).toBe('1');
      }
    });
  });

  describe('dropEdge', () => {
    it('batch-deletes both edge items by key', async () => {
      ddbMock.on(BatchWriteCommand).resolves({});

      await graph.dropEdge({
        scope: { sprintId: 's1' },
        edgeLabel: 'DEPENDS_ON',
        from: { label: 'Task', id: 'a' },
        to: { label: 'Task', id: 'b' },
      });

      const keys = lastInput(BatchWriteCommand).RequestItems[TABLE].map((r) => r.DeleteRequest.Key);
      expect(keys).toEqual([
        { scopeId: 'SPRINT#s1', sortKey: 'EOUT#a#DEPENDS_ON#b' },
        { scopeId: 'SPRINT#s1', sortKey: 'EIN#b#DEPENDS_ON#a' },
      ]);
    });
  });

  describe('updateEdge', () => {
    it('reads the forward item, merges properties, and re-puts both items', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: edgeOutItem('PROJECT#p1', 'Project', 'p1', 'HAS_MEMBER', 'User', 'u1', {
          role: 'member',
        }),
      });
      ddbMock.on(BatchWriteCommand).resolves({});

      await graph.updateEdge({
        scope: { projectId: 'p1' },
        edgeLabel: 'HAS_MEMBER',
        from: { label: 'Project', id: 'p1' },
        to: { label: 'User', id: 'u1' },
        properties: { role: 'admin' },
      });

      // Located the forward edge item by key.
      expect(lastInput(GetCommand).Key).toEqual({
        scopeId: 'PROJECT#p1',
        sortKey: 'EOUT#p1#HAS_MEMBER#u1',
      });

      const items = lastInput(BatchWriteCommand).RequestItems[TABLE].map((r) => r.PutRequest.Item);
      expect(items).toHaveLength(2);

      const forward = items.find((i) => i.sortKey.startsWith('EOUT#'));
      const reverse = items.find((i) => i.sortKey.startsWith('EIN#'));

      expect(forward.sortKey).toBe('EOUT#p1#HAS_MEMBER#u1');
      expect(reverse.sortKey).toBe('EIN#u1#HAS_MEMBER#p1');
      for (const item of [forward, reverse]) {
        expect(item.scopeId).toBe('PROJECT#p1');
        expect(item.edgeLabel).toBe('HAS_MEMBER');
        expect(item.fromId).toBe('p1');
        expect(item.toId).toBe('u1');
        expect(item.fromLabel).toBe('Project');
        expect(item.toLabel).toBe('User');
        // overwritten property
        expect(item.role).toBe('admin');
      }
    });

    it('is a no-op when the edge does not exist', async () => {
      ddbMock.on(GetCommand).resolves({});
      await graph.updateEdge({
        scope: { projectId: 'p1' },
        edgeLabel: 'HAS_MEMBER',
        from: { label: 'Project', id: 'p1' },
        to: { label: 'User', id: 'missing' },
        properties: { role: 'admin' },
      });
      expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    });
  });

  describe('updateNode', () => {
    it('locates scope via GSI1, then UpdateItem on the primary key', async () => {
      ddbMock
        .on(QueryCommand)
        .resolves({ Items: [nodeItem('SPRINT#s1', 'Task', 't1', { status: 'todo' })] });
      ddbMock.on(UpdateCommand).resolves({
        Attributes: nodeItem('SPRINT#s1', 'Task', 't1', { status: 'done' }),
      });

      const node = await graph.updateNode({
        label: 'Task',
        id: 't1',
        properties: { status: 'done' },
      });

      const input = lastInput(UpdateCommand);
      expect(input.Key).toEqual({ scopeId: 'SPRINT#s1', sortKey: 'NODE#Task#t1' });
      expect(input.UpdateExpression).toBe('SET #p0 = :p0');
      expect(input.ExpressionAttributeNames).toEqual({ '#p0': 'status' });
      expect(input.ExpressionAttributeValues).toEqual({ ':p0': 'done' });
      expect(node).toEqual({ id: 't1', label: 'Task', status: 'done' });
    });

    it('returns null when the node does not exist', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      expect(await graph.updateNode({ label: 'Task', id: 'x', properties: { a: 'b' } })).toBeNull();
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    });

    it('ignores attempts to change id or label', async () => {
      ddbMock
        .on(QueryCommand)
        .resolves({ Items: [nodeItem('SPRINT#s1', 'Task', 't1', { status: 'todo' })] });

      const node = await graph.updateNode({
        label: 'Task',
        id: 't1',
        properties: { id: 'hacked', label: 'Evil' },
      });

      // No mutable props -> no UpdateItem, returns existing clean node.
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(node).toEqual({ id: 't1', label: 'Task', status: 'todo' });
    });
  });

  describe('deleteNode', () => {
    it('locates scope via GSI1 then deletes the node item', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [nodeItem('SPRINT#s1', 'Task', 't1')] });
      ddbMock.on(DeleteCommand).resolves({});

      await graph.deleteNode({ label: 'Task', id: 't1' });

      expect(lastInput(DeleteCommand).Key).toEqual({
        scopeId: 'SPRINT#s1',
        sortKey: 'NODE#Task#t1',
      });
    });

    it('is a no-op when the node is absent', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      await graph.deleteNode({ label: 'Task', id: 'gone' });
      expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
    });
  });

  describe('deleteNodeWithEdges', () => {
    it('deletes the node item then batch-deletes its incident EOUT/EIN edges', async () => {
      // getRawNode (GSI1) locates the node + its scope.
      ddbMock
        .on(QueryCommand, {
          IndexName: 'NodeByIdIndex',
          ExpressionAttributeValues: { ':nk': 'Repository#repo1' },
        })
        .resolves({ Items: [nodeItem('PROJECT#p1', 'Repository', 'repo1')] });
      // EOUT prefix query in the partition.
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':s': 'PROJECT#p1', ':sk': 'EOUT#repo1#' },
        })
        .resolves({
          Items: [edgeOutItem('PROJECT#p1', 'Repository', 'repo1', 'RELATES_TO', 'Artifact', 'a1')],
        });
      // EIN prefix query in the partition.
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':s': 'PROJECT#p1', ':sk': 'EIN#repo1#' },
        })
        .resolves({
          Items: [edgeInItem('PROJECT#p1', 'Project', 'p1', 'HAS_REPO', 'Repository', 'repo1')],
        });
      ddbMock.on(DeleteCommand).resolves({});
      ddbMock.on(BatchWriteCommand).resolves({});

      await graph.deleteNodeWithEdges({ label: 'Repository', id: 'repo1' });

      // The node item is deleted by its primary key.
      expect(lastInput(DeleteCommand).Key).toEqual({
        scopeId: 'PROJECT#p1',
        sortKey: 'NODE#Repository#repo1',
      });

      // Both incident edge items are deleted by their stored sortKeys.
      const keys = lastInput(BatchWriteCommand).RequestItems[TABLE].map((r) => r.DeleteRequest.Key);
      expect(keys).toEqual([
        { scopeId: 'PROJECT#p1', sortKey: 'EOUT#repo1#RELATES_TO#a1' },
        { scopeId: 'PROJECT#p1', sortKey: 'EIN#repo1#HAS_REPO#p1' },
      ]);
    });

    it('is a no-op when the node is absent', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      await graph.deleteNodeWithEdges({ label: 'Repository', id: 'gone' });
      expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    });

    it('does not BatchWrite when the node has no incident edges', async () => {
      ddbMock
        .on(QueryCommand, {
          IndexName: 'NodeByIdIndex',
          ExpressionAttributeValues: { ':nk': 'Repository#repo1' },
        })
        .resolves({ Items: [nodeItem('PROJECT#p1', 'Repository', 'repo1')] });
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':s': 'PROJECT#p1', ':sk': 'EOUT#repo1#' },
        })
        .resolves({ Items: [] });
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':s': 'PROJECT#p1', ':sk': 'EIN#repo1#' },
        })
        .resolves({ Items: [] });
      ddbMock.on(DeleteCommand).resolves({});

      await graph.deleteNodeWithEdges({ label: 'Repository', id: 'repo1' });

      expect(lastInput(DeleteCommand).Key).toEqual({
        scopeId: 'PROJECT#p1',
        sortKey: 'NODE#Repository#repo1',
      });
      expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
    });
  });

  describe('hasMember', () => {
    it('GetItem on the forward HAS_MEMBER edge item', async () => {
      ddbMock
        .on(GetCommand)
        .resolves({ Item: edgeOutItem('PROJECT#p1', 'Project', 'p1', 'HAS_MEMBER', 'User', 'u1') });

      const member = await graph.hasMember({ projectId: 'p1', userId: 'u1' });

      const input = lastInput(GetCommand);
      expect(input.Key).toEqual({
        scopeId: 'PROJECT#p1',
        sortKey: 'EOUT#p1#HAS_MEMBER#u1',
      });
      expect(member).toBe(true);
    });

    it('returns false when no membership edge exists', async () => {
      ddbMock.on(GetCommand).resolves({});
      expect(await graph.hasMember({ projectId: 'p1', userId: 'nobody' })).toBe(false);
    });
  });

  describe('getEdges', () => {
    it('queries only forward EOUT# items in the scope', async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [edgeOutItem('SPRINT#s1', 'Task', 'a', 'DEPENDS_ON', 'Task', 'b')],
      });

      const edges = await graph.getEdges({ sprintId: 's1' });

      expect(lastInput(QueryCommand).ExpressionAttributeValues).toEqual({
        ':s': 'SPRINT#s1',
        ':sk': 'EOUT#',
      });
      expect(edges).toEqual([
        {
          edgeLabel: 'DEPENDS_ON',
          fromId: 'a',
          toId: 'b',
          fromLabel: 'Task',
          toLabel: 'Task',
          source: 'a',
          target: 'b',
          label: 'DEPENDS_ON',
        },
      ]);
    });
  });

  describe('getSprintGraph', () => {
    it('assembles nodes + edges, dedups EIN, and prepends the Sprint node', async () => {
      // First query: the sprint partition (nodes + both edge directions).
      ddbMock
        .on(QueryCommand, {
          KeyConditionExpression: 'scopeId = :s',
          ExpressionAttributeValues: { ':s': 'SPRINT#s1' },
        })
        .resolves({
          Items: [
            nodeItem('SPRINT#s1', 'Task', 'a', { title: 'A' }),
            nodeItem('SPRINT#s1', 'Task', 'b', { title: 'B' }),
            edgeOutItem('SPRINT#s1', 'Task', 'a', 'DEPENDS_ON', 'Task', 'b'),
            edgeInItem('SPRINT#s1', 'Task', 'a', 'DEPENDS_ON', 'Task', 'b'),
          ],
        });
      // GSI1 lookup of the Sprint node.
      ddbMock
        .on(QueryCommand, {
          IndexName: 'NodeByIdIndex',
          ExpressionAttributeValues: { ':nk': 'Sprint#s1' },
        })
        .resolves({ Items: [nodeItem('PROJECT#p1', 'Sprint', 's1', { name: 'Sprint One' })] });

      const { nodes, edges } = await graph.getSprintGraph({ sprintId: 's1' });

      // Sprint node first, then the two task nodes.
      expect(nodes[0]).toEqual({ id: 's1', label: 'Sprint', name: 'Sprint One' });
      expect(nodes.map((n) => n.id)).toEqual(['s1', 'a', 'b']);
      // Only the canonical forward edge survives the EIN dedup.
      expect(edges).toHaveLength(1);
      expect(edges[0]).toMatchObject({
        source: 'a',
        target: 'b',
        label: 'DEPENDS_ON',
      });
    });
  });

  describe('getNeighbors', () => {
    it('resolves scope via GSI1 then queries EOUT prefix for direction=out', async () => {
      // getRawNode (GSI1) for the start node.
      ddbMock
        .on(QueryCommand, {
          IndexName: 'NodeByIdIndex',
          ExpressionAttributeValues: { ':nk': 'Requirement#r1' },
        })
        .resolves({ Items: [nodeItem('SPRINT#s1', 'Requirement', 'r1')] });
      // EOUT prefix query in the partition.
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':s': 'SPRINT#s1', ':sk': 'EOUT#r1#BREAKS_INTO#' },
        })
        .resolves({
          Items: [edgeOutItem('SPRINT#s1', 'Requirement', 'r1', 'BREAKS_INTO', 'UserStory', 'us1')],
        });
      // Neighbour node resolution (GSI1).
      ddbMock
        .on(QueryCommand, {
          IndexName: 'NodeByIdIndex',
          ExpressionAttributeValues: { ':nk': 'UserStory#us1' },
        })
        .resolves({ Items: [nodeItem('SPRINT#s1', 'UserStory', 'us1', { title: 'Story' })] });

      const { nodes, edges } = await graph.getNeighbors({
        label: 'Requirement',
        id: 'r1',
        direction: 'out',
        edgeLabel: 'BREAKS_INTO',
      });

      expect(edges).toHaveLength(1);
      expect(edges[0]).toMatchObject({ source: 'r1', target: 'us1', label: 'BREAKS_INTO' });
      expect(nodes).toEqual([{ id: 'us1', label: 'UserStory', title: 'Story' }]);
    });

    it('returns empty when the start node is not found', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      expect(await graph.getNeighbors({ label: 'Task', id: 'x' })).toEqual({
        nodes: [],
        edges: [],
      });
    });
  });

  describe('pagination', () => {
    it('listNodes follows LastEvaluatedKey across pages', async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [nodeItem('SPRINT#s1', 'Task', 't1')],
          LastEvaluatedKey: { scopeId: 'SPRINT#s1', sortKey: 'NODE#Task#t1' },
        })
        .resolvesOnce({
          Items: [nodeItem('SPRINT#s1', 'Task', 't2')],
        });

      const nodes = await graph.listNodes({ sprintId: 's1', label: 'Task' });

      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
      // Second call carried the ExclusiveStartKey from page one.
      const secondInput = ddbMock.commandCalls(QueryCommand)[1].args[0].input;
      expect(secondInput.ExclusiveStartKey).toEqual({
        scopeId: 'SPRINT#s1',
        sortKey: 'NODE#Task#t1',
      });
      expect(nodes.map((n) => n.id)).toEqual(['t1', 't2']);
    });
  });
});
