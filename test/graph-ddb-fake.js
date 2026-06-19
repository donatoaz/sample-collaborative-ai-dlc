// In-memory fake of lambda/shared/graph-ddb.js for unit tests.
//
// The REST Lambdas delegate all graph access to the graph-ddb client, so tests
// mock that module with this fake instead of standing up a real DynamoDB (or
// the old Gremlin testcontainer). It keeps an adjacency-list store in memory and
// implements the same surface + return shapes the real client guarantees:
//   - nodes are plain { id, label, ...props } objects (internal attrs stripped)
//   - edges are { edgeLabel, fromId, toId, fromLabel, toLabel, source, target,
//     label, ...props }
//
// Usage in a test file:
//
//   import { createGraphFake } from '../../../test/graph-ddb-fake.js';
//   const graph = createGraphFake();
//   vi.mock('../../shared/graph-ddb.js', () => graph.module);   // ESM lambdas
//   // or for the CommonJS lambdas the handler requires './shared/graph-ddb',
//   // which vitest resolves to ../../shared/graph-ddb.js — mock that path.
//
//   beforeEach(() => graph.reset());
//
// The fake is intentionally simple: it does not enforce scope partitioning
// beyond what the read paths need (listNodes/getEdges/getSprintGraph filter by
// the scopeId derived from the seed/scope), matching the real client's
// partition-Query semantics closely enough for handler-level assertions.

export function createGraphFake() {
  // nodeKey (`<label>#<id>`) -> { scopeId, node:{id,label,...props} }
  let nodes;
  // array of edge records { scopeId, edgeLabel, fromId, toId, fromLabel, toLabel, ...props }
  let edges;

  const reset = () => {
    nodes = new Map();
    edges = [];
  };
  reset();

  const nodeKey = (label, id) => `${label}#${id}`;

  const scopeIdFor = (scope) => {
    if (!scope) throw new Error('scope is required');
    if (scope.sprintId) return `SPRINT#${scope.sprintId}`;
    if (scope.projectId) return `PROJECT#${scope.projectId}`;
    if (scope.scopeId) return scope.scopeId;
    throw new Error('scope must contain sprintId, projectId, or scopeId');
  };

  const resolveScopeId = (arg) => {
    if (arg.scopeId) return arg.scopeId;
    if (arg.sprintId) return `SPRINT#${arg.sprintId}`;
    if (arg.projectId) return `PROJECT#${arg.projectId}`;
    throw new Error('expected scopeId, sprintId, or projectId');
  };

  const cleanEdge = (e) => {
    const { scopeId, ...rest } = e; // eslint-disable-line no-unused-vars
    return { ...rest, source: e.fromId, target: e.toId, label: e.edgeLabel };
  };

  // ─── reads ───

  const getNode = async ({ label, id }) => {
    const entry = nodes.get(nodeKey(label, id));
    return entry ? { ...entry.node } : null;
  };

  const listNodes = async (arg) => {
    const { label } = arg;
    const scopeId = resolveScopeId(arg);
    const out = [];
    for (const { scopeId: s, node } of nodes.values()) {
      if (s === scopeId && node.label === label) out.push({ ...node });
    }
    return out;
  };

  const findNodes = async ({ label, property, value }) => {
    const out = [];
    for (const { node } of nodes.values()) {
      if (node.label === label) out.push({ ...node });
    }
    if (property === undefined) return out;
    return out.filter((n) => n[property] === value);
  };

  const getNeighbors = async ({ label, id, direction = 'out', edgeLabel }) => {
    const entry = nodes.get(nodeKey(label, id));
    if (!entry) return { nodes: [], edges: [] };

    const matched = edges.filter((e) => {
      if (edgeLabel && e.edgeLabel !== edgeLabel) return false;
      const isOut = e.fromId === id && e.fromLabel === label;
      const isIn = e.toId === id && e.toLabel === label;
      if (direction === 'out') return isOut;
      if (direction === 'in') return isIn;
      return isOut || isIn;
    });

    const cleaned = matched.map(cleanEdge);
    const seen = new Set();
    const neighborNodes = [];
    for (const e of matched) {
      const isOut = e.fromId === id && e.fromLabel === label;
      const nLabel = isOut ? e.toLabel : e.fromLabel;
      const nId = isOut ? e.toId : e.fromId;
      const key = nodeKey(nLabel, nId);
      if (seen.has(key)) continue;
      seen.add(key);
      const n = nodes.get(key);
      if (n) neighborNodes.push({ ...n.node });
    }
    return { nodes: neighborNodes, edges: cleaned };
  };

  const getSprintGraph = async ({ sprintId }) => {
    const scopeId = `SPRINT#${sprintId}`;
    const nodeList = [];
    for (const { scopeId: s, node } of nodes.values()) {
      if (s === scopeId) nodeList.push({ ...node });
    }
    const edgeList = edges.filter((e) => e.scopeId === scopeId).map(cleanEdge);
    const sprintNode = nodes.get(nodeKey('Sprint', sprintId));
    if (sprintNode) nodeList.unshift({ ...sprintNode.node });
    return { nodes: nodeList, edges: edgeList };
  };

  const getEdges = async (arg) => {
    const scopeId = resolveScopeId(arg);
    return edges.filter((e) => e.scopeId === scopeId).map(cleanEdge);
  };

  const hasMember = async ({ projectId, userId, edgeLabel = 'HAS_MEMBER' }) =>
    edges.some(
      (e) =>
        e.scopeId === `PROJECT#${projectId}` &&
        e.edgeLabel === edgeLabel &&
        e.fromId === projectId &&
        e.toId === userId,
    );

  // ─── writes ───

  const addNode = async ({ scope, label, id, properties = {} }) => {
    const scopeId = scopeIdFor(scope);
    const node = { ...properties, id, label };
    nodes.set(nodeKey(label, id), { scopeId, node });
    return { ...node };
  };

  const updateNode = async ({ label, id, properties = {} }) => {
    const entry = nodes.get(nodeKey(label, id));
    if (!entry) return null;
    for (const [k, v] of Object.entries(properties)) {
      if (k === 'id' || k === 'label') continue;
      entry.node[k] = v;
    }
    return { ...entry.node };
  };

  const deleteNode = async ({ label, id }) => {
    nodes.delete(nodeKey(label, id));
  };

  const deleteNodeWithEdges = async ({ label, id }) => {
    nodes.delete(nodeKey(label, id));
    edges = edges.filter(
      (e) =>
        !((e.fromId === id && e.fromLabel === label) || (e.toId === id && e.toLabel === label)),
    );
  };

  const addEdge = async ({ scope, edgeLabel, from, to, properties = {} }) => {
    const scopeId = scopeIdFor(scope);
    // De-dup on (scopeId, edgeLabel, from, to) so re-adds don't pile up.
    const exists = edges.some(
      (e) =>
        e.scopeId === scopeId &&
        e.edgeLabel === edgeLabel &&
        e.fromId === from.id &&
        e.toId === to.id,
    );
    if (exists) return;
    edges.push({
      scopeId,
      edgeLabel,
      fromId: from.id,
      toId: to.id,
      fromLabel: from.label,
      toLabel: to.label,
      ...properties,
    });
  };

  const updateEdge = async ({ scope, edgeLabel, from, to, properties = {} }) => {
    const scopeId = scopeIdFor(scope);
    const edge = edges.find(
      (e) =>
        e.scopeId === scopeId &&
        e.edgeLabel === edgeLabel &&
        e.fromId === from.id &&
        e.toId === to.id,
    );
    if (!edge) return;
    for (const [k, v] of Object.entries(properties)) edge[k] = v;
  };

  const dropEdge = async ({ scope, edgeLabel, from, to }) => {
    const scopeId = scopeIdFor(scope);
    edges = edges.filter(
      (e) =>
        !(
          e.scopeId === scopeId &&
          e.edgeLabel === edgeLabel &&
          e.fromId === from.id &&
          e.toId === to.id
        ),
    );
  };

  // The mock module object (matches graph-ddb.js named exports).
  const module = {
    getNode,
    listNodes,
    findNodes,
    getNeighbors,
    getSprintGraph,
    getEdges,
    hasMember,
    addNode,
    updateNode,
    deleteNode,
    deleteNodeWithEdges,
    addEdge,
    updateEdge,
    dropEdge,
  };

  // Direct seeding helpers for tests (bypass scope checks where convenient).
  const seedNode = (scopeId, label, id, props = {}) => {
    nodes.set(nodeKey(label, id), { scopeId, node: { ...props, id, label } });
  };
  const seedEdge = (scopeId, edgeLabel, from, to, props = {}) => {
    edges.push({
      scopeId,
      edgeLabel,
      fromId: from.id,
      toId: to.id,
      fromLabel: from.label,
      toLabel: to.label,
      ...props,
    });
  };

  return {
    module,
    reset,
    seedNode,
    seedEdge,
    getNode,
    addNode,
    addEdge,
    _nodes: () => nodes,
    _edges: () => edges,
  };
}
