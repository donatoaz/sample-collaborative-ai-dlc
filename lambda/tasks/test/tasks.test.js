import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const NOW = new Date('2026-01-01T00:00:00.000Z');

// The handler delegates all graph access to ../shared/graph-ddb.js. We mock that
// module with an in-memory adjacency-list fake (see test/graph-ddb-fake.js), so
// these tests no longer need the Gremlin testcontainer — they exercise the same
// create/read/update/delete round-trips against the fake. vi.hoisted makes the
// fake instance available inside the hoisted vi.mock factory.
const graph = vi.hoisted(() => {
  // Lazy-require inside the factory: the import would otherwise run before
  // hoisting. The fake is pure ESM, so use dynamic import via a holder.
  return { instance: null };
});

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
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const claims = (sub, email = `${sub}@x`) => ({
  requestContext: { authorizer: { claims: { sub, email } } },
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Seed a project + sprint + member in the graph fake (the tasks lambda doesn't
// create these). Mirrors the old gremlin seeding: Project (project scope),
// Sprint (project scope), HAS_SPRINT + HAS_MEMBER edges (project scope).
const seedProjectAndSprint = (ownerSub) => {
  const projectId = randomUUID();
  const sprintId = randomUUID();
  const g = graph.instance;
  const pScope = `PROJECT#${projectId}`;

  g.seedNode(pScope, 'User', ownerSub, { email: `${ownerSub}@x` });
  g.seedNode(pScope, 'Project', projectId, { name: 'TestProject' });
  g.seedEdge(
    pScope,
    'HAS_MEMBER',
    { label: 'Project', id: projectId },
    { label: 'User', id: ownerSub },
    { role: 'owner' },
  );
  g.seedNode(pScope, 'Sprint', sprintId, { name: 'Sprint 1' });
  g.seedEdge(
    pScope,
    'HAS_SPRINT',
    { label: 'Project', id: projectId },
    { label: 'Sprint', id: sprintId },
  );

  return { projectId, sprintId };
};

const createTask = async (sub, sprintId, body = { title: 'Task 1' }) => {
  const res = await handler({
    httpMethod: 'POST',
    pathParameters: { sprintId },
    body: JSON.stringify(body),
    ...claims(sub),
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body);
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /sprints/:sprintId/tasks', () => {
  it('creates a task with defaults', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const created = await createTask(sub, sprintId, { title: 'My Task', description: 'desc' });
    expect(created).toEqual({
      id: expect.stringMatching(UUID_RE),
      title: 'My Task',
      description: 'desc',
      status: 'todo',
      sprintId,
      dependencies: [],
    });
  });

  it('creates a task with dependencies', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const dep = await createTask(sub, sprintId, { title: 'Dep' });
    const task = await createTask(sub, sprintId, {
      title: 'Main',
      dependencies: [dep.id],
    });
    expect(task.dependencies).toEqual([dep.id]);
  });
});

describe('GET /sprints/:sprintId/tasks', () => {
  it('lists tasks in a sprint', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    await createTask(sub, sprintId, { title: 'A' });
    await createTask(sub, sprintId, { title: 'B' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { sprintId },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const tasks = JSON.parse(res.body);
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => t.title).sort()).toEqual(['A', 'B']);
  });

  it('returns a single task by id', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'Solo' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { sprintId, taskId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ id, title: 'Solo' });
  });

  it('returns 404 for non-existent task', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { sprintId, taskId: 'nonexistent' },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /sprints/:sprintId/tasks/:taskId', () => {
  it('updates task title when status is todo', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'Old' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ title: 'New' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).title).toBe('New');
  });

  it('allows status change regardless of current status', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    // Move to in_progress
    let res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'in_progress' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('in_progress');

    // Move to done
    res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'done' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('done');
  });

  it('rejects non-status field edits when status is not todo', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    // Move to in_progress
    await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'in_progress' }),
      ...claims(sub),
    });

    // Try to update title — should fail
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ title: 'Nope' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toContain('status is todo');
  });

  it('returns 401 when sub is missing', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'done' }),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 403 when user is not a project member', async () => {
    const sub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    // Create a different user vertex (no membership edge)
    graph.instance.seedNode('PROJECT#x', 'User', otherSub, { email: `${otherSub}@x` });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'done' }),
      ...claims(otherSub),
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 when task does not belong to sprint', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { sprintId: otherSprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId: otherSprintId, taskId: id },
      body: JSON.stringify({ status: 'done' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('DELETE /sprints/:sprintId/tasks/:taskId', () => {
  it('deletes a task and returns 204', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'Doomed' });

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { sprintId, taskId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(204);

    // Confirm it's gone
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { sprintId, taskId: id },
      ...claims(sub),
    });
    expect(fetched.statusCode).toBe(404);
  });
});

describe('MCP servers sub-resource', () => {
  it('GET returns empty array for new task', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/mcp-servers`,
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).mcpServers).toBe('[]');
  });

  it('PUT saves valid mcp-servers config', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const mcpServers = JSON.stringify([{ name: 'myServer', command: 'node', args: ['server.js'] }]);

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/mcp-servers`,
      body: JSON.stringify({ mcpServers }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).saved).toBe(true);
  });

  it('PUT rejects when task is not in todo status', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    // Move to in_progress
    await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'in_progress' }),
      ...claims(sub),
    });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/mcp-servers`,
      body: JSON.stringify({ mcpServers: '{}' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
  });
});

describe('Steering docs sub-resource', () => {
  it('PUT saves steering docs metadata', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'test-bucket');
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: [{ filename: 'guide.md' }] }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.saved).toBe(true);
    expect(body.uploadUrls).toHaveLength(1);
    expect(body.uploadUrls[0].filename).toBe('guide.md');
    vi.stubEnv('ARTIFACTS_BUCKET', undefined);
  });

  it('PUT rejects invalid filenames', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'test-bucket');
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: [{ filename: '../evil.md' }] }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('Invalid filename');
    vi.stubEnv('ARTIFACTS_BUCKET', undefined);
  });

  it('PUT rejects non-.md filenames', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'test-bucket');
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: [{ filename: 'notes.txt' }] }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    vi.stubEnv('ARTIFACTS_BUCKET', undefined);
  });

  it('PUT rejects when task is not in todo status', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'test-bucket');
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      body: JSON.stringify({ status: 'in_progress' }),
      ...claims(sub),
    });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: [{ filename: 'doc.md' }] }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    vi.stubEnv('ARTIFACTS_BUCKET', undefined);
  });

  it('PUT returns 500 when ARTIFACTS_BUCKET is not set', async () => {
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: [{ filename: 'doc.md' }] }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).error).toContain('ARTIFACTS_BUCKET');
  });

  it('PUT rejects more than 20 documents', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'test-bucket');
    const sub = `u-${randomUUID()}`;
    const { sprintId } = seedProjectAndSprint(sub);
    const { id } = await createTask(sub, sprintId, { title: 'T' });

    const docs = Array.from({ length: 21 }, (_, i) => ({ filename: `doc${i}.md` }));
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId, taskId: id },
      path: `/sprints/${sprintId}/tasks/${id}/steering-docs`,
      body: JSON.stringify({ steeringDocs: docs }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('Maximum 20');
    vi.stubEnv('ARTIFACTS_BUCKET', undefined);
  });
});
