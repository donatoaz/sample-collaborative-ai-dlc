import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const NOW = new Date('2026-01-01T00:00:00.000Z');

// The handler delegates to ../shared/graph-ddb.js, mocked here with the
// in-memory adjacency-list fake (see test/graph-ddb-fake.js) — no Gremlin
// testcontainer needed.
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
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const addSprint = (sprintId) => {
  graph.instance.seedNode(`PROJECT#p-${sprintId}`, 'Sprint', sprintId, {});
};

const get = (sprintId) => handler({ httpMethod: 'GET', pathParameters: { sprintId } });

const post = (sprintId, data) =>
  handler({ httpMethod: 'POST', pathParameters: { sprintId }, body: JSON.stringify(data) });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /sprints/:sprintId/timeline', () => {
  it('returns an empty list when the sprint has no events', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    const res = await get(sprintId);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('returns events ordered by timestamp descending', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    await post(sprintId, {
      type: 'created',
      title: 'First',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    await post(sprintId, {
      type: 'updated',
      title: 'Third',
      timestamp: '2026-01-03T00:00:00.000Z',
    });
    await post(sprintId, {
      type: 'updated',
      title: 'Second',
      timestamp: '2026-01-02T00:00:00.000Z',
    });

    const res = await get(sprintId);
    expect(res.statusCode).toBe(200);
    const titles = JSON.parse(res.body).map((e) => e.title);
    expect(titles).toEqual(['Third', 'Second', 'First']);
  });

  it('maps every persisted property into the camelCase response shape', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    await post(sprintId, {
      type: 'comment',
      title: 'A title',
      detail: 'some detail',
      userId: 'u-1',
      userName: 'Alice',
      timestamp: '2026-02-02T00:00:00.000Z',
      questionId: 'q-42',
    });

    const res = await get(sprintId);
    const [event] = JSON.parse(res.body);
    expect(event).toEqual({
      id: expect.stringMatching(UUID_RE),
      type: 'comment',
      title: 'A title',
      detail: 'some detail',
      userId: 'u-1',
      userName: 'Alice',
      timestamp: '2026-02-02T00:00:00.000Z',
      sprintId,
      questionId: 'q-42',
    });
  });

  it('does not return events belonging to a different sprint', async () => {
    const sprintId = `s-${randomUUID()}`;
    const otherSprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    addSprint(otherSprintId);
    await post(otherSprintId, { type: 'created', title: 'Foreign' });

    const res = await get(sprintId);
    expect(JSON.parse(res.body)).toEqual([]);
  });
});

describe('POST /sprints/:sprintId/timeline', () => {
  it('creates an event, wires the HAS_TIMELINE_EVENT edge, and echoes it back', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    const res = await post(sprintId, {
      type: 'created',
      title: 'Sprint started',
      detail: 'kicked off',
      userId: 'u-7',
      userName: 'Bob',
      timestamp: '2026-03-03T00:00:00.000Z',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toEqual({
      id: expect.stringMatching(UUID_RE),
      type: 'created',
      title: 'Sprint started',
      detail: 'kicked off',
      userId: 'u-7',
      userName: 'Bob',
      timestamp: '2026-03-03T00:00:00.000Z',
      sprintId,
      questionId: '',
    });

    // Follow-up GET confirms the edge from the sprint was created.
    const fetched = await get(sprintId);
    expect(JSON.parse(fetched.body)).toHaveLength(1);
    expect(JSON.parse(fetched.body)[0].id).toBe(JSON.parse(res.body).id);
  });

  it('defaults timestamp to now and optional fields to empty strings', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    const res = await post(sprintId, { type: 'created', title: 'Minimal' });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toEqual({
      id: expect.stringMatching(UUID_RE),
      type: 'created',
      title: 'Minimal',
      detail: '',
      userId: '',
      userName: '',
      timestamp: NOW.toISOString(),
      sprintId,
      questionId: '',
    });
  });

  it('persists questionId so question events can deep-link to the question', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);

    const res = await post(sprintId, {
      type: 'question_answered',
      title: 'Answered agent question',
      userName: 'Alice',
      questionId: 'q-123',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).questionId).toBe('q-123');

    const fetched = await get(sprintId);
    const [event] = JSON.parse(fetched.body);
    expect(event.questionId).toBe('q-123');
  });
});

describe('method routing', () => {
  it('returns 405 for an unsupported method', async () => {
    const sprintId = `s-${randomUUID()}`;
    addSprint(sprintId);
    const res = await handler({ httpMethod: 'PATCH', pathParameters: { sprintId } });
    expect(res.statusCode).toBe(405);
    expect(JSON.parse(res.body)).toEqual({ error: 'Method not allowed' });
  });
});
