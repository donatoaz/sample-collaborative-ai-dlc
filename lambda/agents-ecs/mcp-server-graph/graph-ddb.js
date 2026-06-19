'use strict';

/**
 * DynamoDB adjacency-list graph client.
 *
 * Replaces the Gremlin/Neptune graph store with a single DynamoDB table modelled
 * as an adjacency list. Shared between the ESM REST Lambdas (imported through the
 * existing esbuild CommonJS interop) and the CommonJS MCP server (vendored into
 * its Docker image at build time), so this module is plain CommonJS.
 *
 * Schema (see docs/concepts/graph-store-migration.md):
 *   - Table name from env GRAPH_TABLE.
 *   - PK  `scopeId`: SPRINT#<sprintId> | PROJECT#<projectId>
 *   - SK  `sortKey`:
 *       node     -> NODE#<label>#<id>
 *       edge fwd -> EOUT#<fromId>#<edgeLabel>#<toId>
 *       edge rev -> EIN#<toId>#<edgeLabel>#<fromId>
 *   - GSI1 NodeByIdIndex:    PK nodeKey  (<label>#<id>)
 *   - GSI2 NodeByLabelIndex: PK gsiLabel (<label>), SK gsiId (<id>)
 *
 * Callers work in terms of nodes, edges, labels, and ids — never raw keys. The
 * client takes/returns plain JS objects (DocumentClient style).
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
  BatchWriteCommand,
} = require('@aws-sdk/lib-dynamodb');

const GSI1 = 'NodeByIdIndex';
const GSI2 = 'NodeByLabelIndex';

// Attributes the client manages internally; stripped from returned node objects
// so callers see a clean { id, label, ...props }.
const INTERNAL_NODE_ATTRS = ['scopeId', 'sortKey', 'nodeKey', 'gsiLabel', 'gsiId'];

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const tableName = () => process.env.GRAPH_TABLE;

// ─── key builders (internal) ───

/** Derive the partition scopeId from a scope descriptor. */
function scopeIdFor(scope) {
  if (!scope) throw new Error('scope is required ({ sprintId } or { projectId })');
  if (scope.sprintId) return `SPRINT#${scope.sprintId}`;
  if (scope.projectId) return `PROJECT#${scope.projectId}`;
  // Allow passing an already-built scopeId through unchanged.
  if (scope.scopeId) return scope.scopeId;
  throw new Error('scope must contain sprintId, projectId, or scopeId');
}

/** Resolve a { scopeId | sprintId | projectId } argument to a raw scopeId string. */
function resolveScopeId(arg) {
  if (arg.scopeId) return arg.scopeId;
  if (arg.sprintId) return `SPRINT#${arg.sprintId}`;
  if (arg.projectId) return `PROJECT#${arg.projectId}`;
  throw new Error('expected scopeId, sprintId, or projectId');
}

const nodeKey = (label, id) => `${label}#${id}`;
const nodeSortKey = (label, id) => `NODE#${label}#${id}`;
const edgeOutKey = (fromId, edgeLabel, toId) => `EOUT#${fromId}#${edgeLabel}#${toId}`;
const edgeInKey = (toId, edgeLabel, fromId) => `EIN#${toId}#${edgeLabel}#${fromId}`;

// ─── shape helpers (internal) ───

/** Strip internal attributes from a stored node item. */
function cleanNode(item) {
  if (!item) return null;
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (!INTERNAL_NODE_ATTRS.includes(k)) out[k] = v;
  }
  return out;
}

/** Project a stored edge item to the canonical edge shape. */
function cleanEdge(item) {
  const props = {};
  for (const [k, v] of Object.entries(item)) {
    if (['scopeId', 'sortKey', 'edgeLabel', 'fromId', 'toId', 'fromLabel', 'toLabel'].includes(k))
      continue;
    props[k] = v;
  }
  return {
    edgeLabel: item.edgeLabel,
    fromId: item.fromId,
    toId: item.toId,
    fromLabel: item.fromLabel,
    toLabel: item.toLabel,
    source: item.fromId,
    target: item.toId,
    label: item.edgeLabel,
    ...props,
  };
}

/** Run a Query, following LastEvaluatedKey until the full result set is collected. */
async function queryAll(params) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await ddb.send(new QueryCommand({ ...params, ExclusiveStartKey }));
    if (res.Items) items.push(...res.Items);
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

// ─── reads ───

/**
 * Fetch a single node by label + id via GSI1. Returns the clean node object or null.
 */
async function getNode({ label, id }) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: tableName(),
      IndexName: GSI1,
      KeyConditionExpression: 'nodeKey = :nk',
      ExpressionAttributeValues: { ':nk': nodeKey(label, id) },
      Limit: 1,
    }),
  );
  const item = (res.Items || [])[0];
  return item ? cleanNode(item) : null;
}

/**
 * Internal: fetch the raw stored node item (keeps internal attrs, incl. scopeId).
 */
async function getRawNode({ label, id }) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: tableName(),
      IndexName: GSI1,
      KeyConditionExpression: 'nodeKey = :nk',
      ExpressionAttributeValues: { ':nk': nodeKey(label, id) },
      Limit: 1,
    }),
  );
  return (res.Items || [])[0] || null;
}

/**
 * List all nodes of a label within a scope (Query PK + begins_with NODE#<label>#).
 * Accepts { scopeId | sprintId | projectId, label }.
 */
async function listNodes(arg) {
  const { label } = arg;
  const scopeId = resolveScopeId(arg);
  const items = await queryAll({
    TableName: tableName(),
    KeyConditionExpression: 'scopeId = :s AND begins_with(sortKey, :sk)',
    ExpressionAttributeValues: { ':s': scopeId, ':sk': `NODE#${label}#` },
  });
  return items.map(cleanNode);
}

/**
 * Find nodes of a label whose property equals value (Query GSI2 by label,
 * filter app-side — mirrors the Gremlin fetch-then-filter, bounded to one label).
 */
async function findNodes({ label, property, value }) {
  const items = await queryAll({
    TableName: tableName(),
    IndexName: GSI2,
    KeyConditionExpression: 'gsiLabel = :l',
    ExpressionAttributeValues: { ':l': label },
  });
  const cleaned = items.map(cleanNode);
  if (property === undefined) return cleaned;
  return cleaned.filter((n) => n[property] === value);
}

/**
 * Get neighbours of a node, optionally filtered by direction and edge label.
 * Resolves the node's scope via GSI1, then Queries EOUT#/EIN# prefixes in the
 * node's partition. Returns { nodes, edges }, where nodes are the resolved
 * neighbour nodes (looked up by their endpoint label+id via GSI1).
 *
 * @param {object} arg
 * @param {string} arg.label
 * @param {string} arg.id
 * @param {'out'|'in'|'both'} [arg.direction='out']
 * @param {string} [arg.edgeLabel]
 */
async function getNeighbors({ label, id, direction = 'out', edgeLabel }) {
  const raw = await getRawNode({ label, id });
  if (!raw) return { nodes: [], edges: [] };
  const scopeId = raw.scopeId;

  const edgeItems = [];
  if (direction === 'out' || direction === 'both') {
    const prefix = edgeLabel ? `EOUT#${id}#${edgeLabel}#` : `EOUT#${id}#`;
    edgeItems.push(
      ...(await queryAll({
        TableName: tableName(),
        KeyConditionExpression: 'scopeId = :s AND begins_with(sortKey, :sk)',
        ExpressionAttributeValues: { ':s': scopeId, ':sk': prefix },
      })),
    );
  }
  if (direction === 'in' || direction === 'both') {
    const prefix = edgeLabel ? `EIN#${id}#${edgeLabel}#` : `EIN#${id}#`;
    edgeItems.push(
      ...(await queryAll({
        TableName: tableName(),
        KeyConditionExpression: 'scopeId = :s AND begins_with(sortKey, :sk)',
        ExpressionAttributeValues: { ':s': scopeId, ':sk': prefix },
      })),
    );
  }

  const edges = edgeItems.map(cleanEdge);

  // Resolve the neighbour node on the far side of each edge.
  const seen = new Set();
  const nodes = [];
  for (const e of edges) {
    const isOut = e.fromId === id && e.fromLabel === label;
    const neighborLabel = isOut ? e.toLabel : e.fromLabel;
    const neighborId = isOut ? e.toId : e.fromId;
    const dedupKey = `${neighborLabel}#${neighborId}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const n = await getNode({ label: neighborLabel, id: neighborId });
    if (n) nodes.push(n);
  }

  return { nodes, edges };
}

/**
 * Get the full subgraph for a sprint: every node in the sprint partition plus the
 * Sprint node itself (fetched via GSI1), and the edges between them (canonical
 * forward EOUT items only — EIN duplicates are dropped).
 *
 * Returns { nodes, edges }.
 */
async function getSprintGraph({ sprintId }) {
  const scopeId = `SPRINT#${sprintId}`;
  const items = await queryAll({
    TableName: tableName(),
    KeyConditionExpression: 'scopeId = :s',
    ExpressionAttributeValues: { ':s': scopeId },
  });

  const nodes = [];
  const edges = [];
  for (const item of items) {
    const sk = item.sortKey || '';
    if (sk.startsWith('NODE#')) {
      nodes.push(cleanNode(item));
    } else if (sk.startsWith('EOUT#')) {
      // Canonical direction only; EIN# items are duplicates of these.
      edges.push(cleanEdge(item));
    }
  }

  // Include the Sprint node itself — it lives in the PROJECT# partition.
  const sprintNode = await getNode({ label: 'Sprint', id: sprintId });
  if (sprintNode) nodes.unshift(sprintNode);

  return { nodes, edges };
}

/**
 * Return all edge items (canonical forward EOUT only) within a scope. Helper for
 * sprint-graph assembly and dependency analysis.
 * Accepts { scopeId | sprintId | projectId }.
 */
async function getEdges(arg) {
  const scopeId = resolveScopeId(arg);
  const items = await queryAll({
    TableName: tableName(),
    KeyConditionExpression: 'scopeId = :s AND begins_with(sortKey, :sk)',
    ExpressionAttributeValues: { ':s': scopeId, ':sk': 'EOUT#' },
  });
  return items.map(cleanEdge);
}

/**
 * Membership check: does Project --HAS_MEMBER--> User exist? GetItem on the
 * forward edge item in the project partition.
 */
async function hasMember({ projectId, userId, edgeLabel = 'HAS_MEMBER' }) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: {
        scopeId: `PROJECT#${projectId}`,
        sortKey: edgeOutKey(projectId, edgeLabel, userId),
      },
    }),
  );
  return Boolean(res.Item);
}

// ─── writes ───

/**
 * Create (or overwrite) a node item. Derives scopeId from scope ({ sprintId } or
 * { projectId }). Properties are stored as plain attributes. Returns the clean node.
 *
 * @param {object} arg
 * @param {object} arg.scope    { sprintId } | { projectId } | { scopeId }
 * @param {string} arg.label
 * @param {string} arg.id
 * @param {object} [arg.properties]
 */
async function addNode({ scope, label, id, properties = {} }) {
  const scopeId = scopeIdFor(scope);
  const item = {
    ...properties,
    scopeId,
    sortKey: nodeSortKey(label, id),
    id,
    label,
    nodeKey: nodeKey(label, id),
    gsiLabel: label,
    gsiId: id,
  };
  await ddb.send(new PutCommand({ TableName: tableName(), Item: item }));
  return cleanNode(item);
}

/**
 * Update properties on an existing node. Locates the node via GSI1 to recover its
 * scopeId, then UpdateItem on the primary key. id and label cannot change.
 * Returns the updated clean node, or null if the node does not exist.
 */
async function updateNode({ label, id, properties = {} }) {
  const raw = await getRawNode({ label, id });
  if (!raw) return null;

  const keys = Object.keys(properties).filter((k) => k !== 'id' && k !== 'label');
  if (keys.length === 0) return cleanNode(raw);

  const names = {};
  const values = {};
  const sets = keys.map((k, i) => {
    names[`#p${i}`] = k;
    values[`:p${i}`] = properties[k];
    return `#p${i} = :p${i}`;
  });

  const res = await ddb.send(
    new UpdateCommand({
      TableName: tableName(),
      Key: { scopeId: raw.scopeId, sortKey: raw.sortKey },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }),
  );
  return cleanNode(res.Attributes);
}

/**
 * Delete a node item. Locates it via GSI1 to recover its scopeId. No-op if absent.
 * (Edges are separate items; drop them with dropEdge.)
 */
async function deleteNode({ label, id }) {
  const raw = await getRawNode({ label, id });
  if (!raw) return;
  await ddb.send(
    new DeleteCommand({
      TableName: tableName(),
      Key: { scopeId: raw.scopeId, sortKey: raw.sortKey },
    }),
  );
}

/**
 * Delete a node AND its incident edge items. Locates the node via GSI1 to recover
 * its scopeId, deletes the node item, then queries its scope partition for every
 * EOUT#<id># and EIN#<id># edge item and deletes those too. No-op if the node is
 * absent.
 *
 * Unlike Gremlin's drop(), which implicitly removes incident edges on a vertex
 * drop, DynamoDB stores node and edge items independently, so the incident edges
 * must be removed explicitly. Per-project (and per-sprint) ownership means all of
 * a node's edges live in its own scope partition, so the cleanup is bounded to a
 * single partition.
 */
async function deleteNodeWithEdges({ label, id }) {
  const raw = await getRawNode({ label, id });
  if (!raw) return;
  const scopeId = raw.scopeId;

  await ddb.send(
    new DeleteCommand({
      TableName: tableName(),
      Key: { scopeId, sortKey: raw.sortKey },
    }),
  );

  const edgeItems = [];
  for (const prefix of [`EOUT#${id}#`, `EIN#${id}#`]) {
    edgeItems.push(
      ...(await queryAll({
        TableName: tableName(),
        KeyConditionExpression: 'scopeId = :s AND begins_with(sortKey, :sk)',
        ExpressionAttributeValues: { ':s': scopeId, ':sk': prefix },
      })),
    );
  }

  // BatchWrite caps at 25 requests per call.
  for (let i = 0; i < edgeItems.length; i += 25) {
    const batch = edgeItems.slice(i, i + 25);
    await ddb.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName()]: batch.map((item) => ({
            DeleteRequest: { Key: { scopeId, sortKey: item.sortKey } },
          })),
        },
      }),
    );
  }
}

/**
 * Create a directed edge, written as TWO items (forward EOUT + reverse EIN) via a
 * single BatchWrite so both endpoints are queryable by begins_with.
 *
 * @param {object} arg
 * @param {object} arg.scope     edge scope ({ sprintId } | { projectId } | { scopeId })
 * @param {string} arg.edgeLabel
 * @param {object} arg.from      { label, id }
 * @param {object} arg.to        { label, id }
 * @param {object} [arg.properties]
 */
async function addEdge({ scope, edgeLabel, from, to, properties = {} }) {
  const scopeId = scopeIdFor(scope);
  const common = {
    scopeId,
    edgeLabel,
    fromId: from.id,
    toId: to.id,
    fromLabel: from.label,
    toLabel: to.label,
    ...properties,
  };
  const forward = { ...common, sortKey: edgeOutKey(from.id, edgeLabel, to.id) };
  const reverse = { ...common, sortKey: edgeInKey(to.id, edgeLabel, from.id) };

  await ddb.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName()]: [{ PutRequest: { Item: forward } }, { PutRequest: { Item: reverse } }],
      },
    }),
  );
}

/**
 * Update the properties on an EXISTING edge. Reads the forward edge item to
 * recover its stored shape (including fromLabel/toLabel), merges the supplied
 * properties over it, and re-puts BOTH items (forward EOUT + reverse EIN) via a
 * single BatchWrite so the two items stay identical to what addEdge writes.
 * Idempotent; no-op if the edge does not exist. Supports HAS_MEMBER role changes.
 *
 * @param {object} arg
 * @param {object} arg.scope     edge scope ({ sprintId } | { projectId } | { scopeId })
 * @param {string} arg.edgeLabel
 * @param {object} arg.from      { label, id }
 * @param {object} arg.to        { label, id }
 * @param {object} [arg.properties]
 */
async function updateEdge({ scope, edgeLabel, from, to, properties = {} }) {
  const scopeId = scopeIdFor(scope);
  const existing = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: { scopeId, sortKey: edgeOutKey(from.id, edgeLabel, to.id) },
    }),
  );
  if (!existing.Item) return;

  const merged = { ...existing.Item, ...properties };
  const common = {
    ...merged,
    scopeId,
    edgeLabel,
    fromId: from.id,
    toId: to.id,
    fromLabel: from.label,
    toLabel: to.label,
  };
  const forward = { ...common, sortKey: edgeOutKey(from.id, edgeLabel, to.id) };
  const reverse = { ...common, sortKey: edgeInKey(to.id, edgeLabel, from.id) };

  await ddb.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName()]: [{ PutRequest: { Item: forward } }, { PutRequest: { Item: reverse } }],
      },
    }),
  );
}

/**
 * Drop an edge: delete both the forward and reverse items.
 *
 * @param {object} arg
 * @param {object} arg.scope     edge scope
 * @param {string} arg.edgeLabel
 * @param {object} arg.from      { label, id } (id required)
 * @param {object} arg.to        { label, id } (id required)
 */
async function dropEdge({ scope, edgeLabel, from, to }) {
  const scopeId = scopeIdFor(scope);
  await ddb.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName()]: [
          { DeleteRequest: { Key: { scopeId, sortKey: edgeOutKey(from.id, edgeLabel, to.id) } } },
          { DeleteRequest: { Key: { scopeId, sortKey: edgeInKey(to.id, edgeLabel, from.id) } } },
        ],
      },
    }),
  );
}

module.exports = {
  // reads
  getNode,
  listNodes,
  findNodes,
  getNeighbors,
  getSprintGraph,
  getEdges,
  hasMember,
  // writes
  addNode,
  updateNode,
  deleteNode,
  deleteNodeWithEdges,
  addEdge,
  updateEdge,
  dropEdge,
  // internal helpers (exported for testing / advanced callers)
  _internal: {
    scopeIdFor,
    resolveScopeId,
    nodeKey,
    nodeSortKey,
    edgeOutKey,
    edgeInKey,
    cleanNode,
    cleanEdge,
  },
};
