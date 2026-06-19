import { beforeAll, beforeEach, afterAll, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// The handler delegates to ../shared/graph-ddb.js (getSprintGraph), mocked here
// with the in-memory adjacency-list fake (see test/graph-ddb-fake.js) — no
// Gremlin testcontainer needed.
const graph = vi.hoisted(() => ({ instance: null }));

vi.mock('../../shared/graph-ddb.js', async () => {
  const { createGraphFake } = await import('../../../test/graph-ddb-fake.js');
  graph.instance = createGraphFake();
  return graph.instance.module;
});

let handler;

beforeAll(async () => {
  ({ handler } = await import('../index.js'));
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  graph.instance.reset();
});

const addSprint = (sprintId) => {
  // Sprint node lives in the PROJECT partition; only its id matters here.
  graph.instance.seedNode(`PROJECT#p-${sprintId}`, 'Sprint', sprintId, {});
};

// Seed a node contained in the sprint (sprint-scoped) plus the structural edge
// that anchors it (CONTAINS / HAS_REVIEW / HAS_PR / HAS_AGENT_RUN).
const addContained = (sprintId, label, props, containment = 'CONTAINS') => {
  const id = props.id ?? `v-${randomUUID()}`;
  const scope = `SPRINT#${sprintId}`;
  const { id: _ignored, ...rest } = props; // eslint-disable-line no-unused-vars
  graph.instance.seedNode(scope, label, id, rest);
  graph.instance.seedEdge(scope, containment, { label: 'Sprint', id: sprintId }, { label, id });
  return id;
};

// Seed an inter-vertex edge in the sprint partition.
const addEdge = (sprintId, fromLabel, fromId, edge, toLabel, toId) => {
  graph.instance.seedEdge(
    `SPRINT#${sprintId}`,
    edge,
    { label: fromLabel, id: fromId },
    { label: toLabel, id: toId },
  );
};

const invoke = (sprintId) => handler({ httpMethod: 'GET', pathParameters: { sprintId } });

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /sprint-graph', () => {
  it('returns empty nodes and edges when the sprint has no contained vertices', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    const res = await invoke(sprintId);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ nodes: [], edges: [] });
  });

  it('uses the title → file_path → agent_type → status → "(unnamed)" label fallback chain', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    const taskId = addContained(sprintId, 'Task', { title: 'T', status: 'open' });
    const fileId = addContained(sprintId, 'CodeFile', { file_path: '/a.js' }, 'CONTAINS');
    const runId = addContained(sprintId, 'AgentRun', { agent_type: 'inception' }, 'HAS_AGENT_RUN');
    const reviewId = addContained(sprintId, 'ReviewItem', { status: 'pending' }, 'HAS_REVIEW');
    const prId = addContained(sprintId, 'PR', {}, 'HAS_PR');

    const res = await invoke(sprintId);
    expect(res.statusCode).toBe(200);
    const { nodes } = JSON.parse(res.body);
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));

    expect(byId[taskId]).toMatchObject({ type: 'Task', label: 'T' });
    expect(byId[fileId]).toMatchObject({ type: 'CodeFile', label: '/a.js' });
    expect(byId[runId]).toMatchObject({ type: 'AgentRun', label: 'inception' });
    expect(byId[reviewId]).toMatchObject({ type: 'ReviewItem', label: 'pending' });
    expect(byId[prId]).toMatchObject({ type: 'PR', label: '(unnamed)' });
  });

  it('flattens node props into top-level node fields', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    const taskId = addContained(sprintId, 'Task', {
      title: 'My Task',
      status: 'in_progress',
      assignee: 'alice',
    });

    const res = await invoke(sprintId);
    const { nodes } = JSON.parse(res.body);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      id: taskId,
      type: 'Task',
      label: 'My Task',
      title: 'My Task',
      status: 'in_progress',
      assignee: 'alice',
    });
  });

  it('includes inter-vertex edges and excludes containment edges', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    const a = addContained(sprintId, 'Task', { title: 'A' });
    const b = addContained(sprintId, 'Task', { title: 'B' });
    addEdge(sprintId, 'Task', a, 'DEPENDS_ON', 'Task', b);

    const res = await invoke(sprintId);
    const { edges } = JSON.parse(res.body);
    expect(edges).toEqual([{ source: a, target: b, label: 'DEPENDS_ON' }]);
  });

  it('excludes edges whose other endpoint is not contained by the sprint', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    const inSprint = addContained(sprintId, 'Task', { title: 'In' });

    // Outside-the-sprint vertex (no CONTAINS edge, lives in another sprint scope)
    const outsideId = `v-${randomUUID()}`;
    graph.instance.seedNode(`SPRINT#other-${sprintId}`, 'Task', outsideId, { title: 'Out' });
    addEdge(sprintId, 'Task', inSprint, 'DEPENDS_ON', 'Task', outsideId);

    const res = await invoke(sprintId);
    const { nodes, edges } = JSON.parse(res.body);
    expect(nodes.map((n) => n.id)).toEqual([inSprint]);
    expect(edges).toEqual([]);
  });

  it('does not return nodes scoped to a different sprint', async () => {
    const sprintId = `s-${randomUUID()}`;
    const otherSprintId = `s-${randomUUID()}`;
    // A node + containment under a DIFFERENT sprint must not leak into this one.
    graph.instance.seedNode(`SPRINT#${otherSprintId}`, 'Task', `v-${randomUUID()}`, {
      title: 'Foreign',
    });

    addSprint(sprintId);
    const res = await invoke(sprintId);
    expect(JSON.parse(res.body)).toEqual({ nodes: [], edges: [] });
  });
});
