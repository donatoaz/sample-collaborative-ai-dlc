import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// The fanout helper is mocked at module level — its internals are covered by
// its consumers' own suites; here we only assert the sprints lambda EMITS the
// server-origin phase-change hint.
vi.mock('../../shared/ws-fanout.js', () => ({ broadcastToSprintChannel: vi.fn() }));
const { broadcastToSprintChannel } = await import('../../shared/ws-fanout.js');

const NOW = new Date('2026-05-28T00:00:00.000Z');

// The handler delegates all graph access to ../shared/graph-ddb.js, mocked here
// with the in-memory adjacency-list fake (see test/graph-ddb-fake.js) — no
// Gremlin testcontainer needed. vi.hoisted shares the fake instance with the
// hoisted vi.mock factory.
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
  vi.mocked(broadcastToSprintChannel).mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const seedProject = ({ gitRepo = 'acme/widgets' } = {}) => {
  const id = randomUUID();
  graph.instance.seedNode(`PROJECT#${id}`, 'Project', id, {
    name: `P-${id.slice(0, 8)}`,
    git_provider: 'github',
    git_repo: gitRepo,
    agent_cli: 'kiro',
    issue_integration_enabled: 'true',
    created_at: NOW.toISOString(),
  });
  return id;
};

// Seeds a Sprint node on the legacy shape (issue_number/issue_url only, no
// tracker_*) — simulates pre-#194 data that hasn't been migrated yet. Sprint is
// project-scoped, with a HAS_SPRINT edge from the project.
const seedLegacySprint = (projectId, { issueNumber = '99', issueUrl = '' } = {}) => {
  const id = randomUUID();
  const pScope = `PROJECT#${projectId}`;
  graph.instance.seedNode(pScope, 'Sprint', id, {
    name: `legacy-${id.slice(0, 8)}`,
    description: '',
    phase: 'INCEPTION',
    sprint_id: id,
    created_at: NOW.toISOString(),
    issue_number: issueNumber,
    issue_url: issueUrl,
  });
  graph.instance.seedEdge(
    pScope,
    'HAS_SPRINT',
    { label: 'Project', id: projectId },
    { label: 'Sprint', id },
  );
  return id;
};

const createSprint = async (projectId, body) => {
  const res = await handler({
    httpMethod: 'POST',
    pathParameters: { projectId },
    body: JSON.stringify(body),
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body);
};

const getSprint = async (sprintId) => {
  const res = await handler({
    httpMethod: 'GET',
    pathParameters: { sprintId },
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body);
};

describe('POST /sprints', () => {
  it('derives a github-issues tracker from issueNumber/issueUrl (legacy frontend path)', async () => {
    const projectId = seedProject({ gitRepo: 'octo/repo' });
    const created = await createSprint(projectId, {
      name: 'S',
      issueNumber: 7,
      issueUrl: 'https://github.com/octo/repo/issues/7',
    });

    expect(created.issueNumber).toBe('7');
    expect(created.issueUrl).toBe('https://github.com/octo/repo/issues/7');
    expect(created.tracker).toEqual({
      provider: 'github-issues',
      instance: 'public',
      externalProjectKey: 'octo/repo',
      resourceType: 'issue',
      resourceId: '7',
      resourceUrl: 'https://github.com/octo/repo/issues/7',
    });
  });

  it('passes through an explicit Jira-shaped tracker payload', async () => {
    const projectId = seedProject({ gitRepo: 'octo/repo' });
    const created = await createSprint(projectId, {
      name: 'Jira sprint',
      tracker: {
        provider: 'jira-cloud',
        instance: 'cloud',
        externalProjectKey: 'PROJ',
        resourceType: 'issue',
        resourceId: 'PROJ-123',
        resourceUrl: 'https://acme.atlassian.net/browse/PROJ-123',
      },
    });

    expect(created.tracker).toMatchObject({
      provider: 'jira-cloud',
      externalProjectKey: 'PROJ',
      resourceId: 'PROJ-123',
    });
    // Legacy fields stay null because the tracker isn't a github-issue.
    expect(created.issueNumber).toBeNull();
    expect(created.issueUrl).toBeNull();
  });

  it('returns tracker=null when no issue or tracker is supplied', async () => {
    const projectId = seedProject();
    const created = await createSprint(projectId, { name: 'plain' });
    expect(created.tracker).toBeNull();
    expect(created.issueNumber).toBeNull();
  });
});

describe('GET /sprints/:id (backward compatibility)', () => {
  it('still surfaces issueNumber/issueUrl for unmigrated legacy sprints', async () => {
    const projectId = seedProject({ gitRepo: 'foo/bar' });
    const sprintId = seedLegacySprint(projectId, {
      issueNumber: '42',
      issueUrl: 'https://github.com/foo/bar/issues/42',
    });

    const fetched = await getSprint(sprintId);
    // Legacy data path: tracker is null because the migration hasn't run,
    // but issueNumber/issueUrl render exactly as before #194.
    expect(fetched.tracker).toBeNull();
    expect(fetched.issueNumber).toBe('42');
    expect(fetched.issueUrl).toBe('https://github.com/foo/bar/issues/42');
  });

  it('round-trips a fresh github-issues sprint and exposes both shapes', async () => {
    const projectId = seedProject({ gitRepo: 'octo/repo' });
    const created = await createSprint(projectId, {
      name: 'S',
      issueNumber: 7,
      issueUrl: 'https://github.com/octo/repo/issues/7',
    });

    const fetched = await getSprint(created.id);
    expect(fetched.tracker).toEqual(created.tracker);
    expect(fetched.issueNumber).toBe('7');
    expect(fetched.issueUrl).toBe('https://github.com/octo/repo/issues/7');
  });
});

describe('DELETE /sprints/:id — discussion cascade', () => {
  it('drops the sprint together with its discussions AND their messages', async () => {
    const projectId = await seedProject();
    const sprintId = await seedLegacySprint(projectId);
    const sScope = `SPRINT#${sprintId}`;

    // Sprint -HAS_DISCUSSION-> Discussion -HAS_MESSAGE-> DiscussionMessage,
    // plus a CONTAINS artifact to confirm the existing cascade still works.
    // Discussion, DiscussionMessage and Task all live in the sprint partition,
    // so the DELETE handler (getSprintGraph + deleteNode) removes them all.
    graph.instance.seedNode(sScope, 'Discussion', 'disc-cascade', { sprint_id: sprintId });
    graph.instance.seedEdge(
      sScope,
      'HAS_DISCUSSION',
      { label: 'Sprint', id: sprintId },
      { label: 'Discussion', id: 'disc-cascade' },
    );
    graph.instance.seedEdge(
      sScope,
      'DISCUSSES',
      { label: 'Discussion', id: 'disc-cascade' },
      { label: 'Sprint', id: sprintId },
    );
    graph.instance.seedNode(sScope, 'DiscussionMessage', 'dm-cascade-msg00001', {
      discussion_id: 'disc-cascade',
    });
    graph.instance.seedEdge(
      sScope,
      'HAS_MESSAGE',
      { label: 'Discussion', id: 'disc-cascade' },
      { label: 'DiscussionMessage', id: 'dm-cascade-msg00001' },
    );
    graph.instance.seedNode(sScope, 'Task', 'task-cascade', {});
    graph.instance.seedEdge(
      sScope,
      'CONTAINS',
      { label: 'Sprint', id: sprintId },
      { label: 'Task', id: 'task-cascade' },
    );

    const res = await handler({ httpMethod: 'DELETE', pathParameters: { sprintId } });
    expect(res.statusCode).toBe(204);

    // Every one of this sprint's nodes — the Sprint, its discussion thread, the
    // thread's messages, and contained artifacts — is gone.
    expect(await graph.instance.getNode({ label: 'Sprint', id: sprintId })).toBeNull();
    expect(await graph.instance.getNode({ label: 'Discussion', id: 'disc-cascade' })).toBeNull();
    expect(
      await graph.instance.getNode({ label: 'DiscussionMessage', id: 'dm-cascade-msg00001' }),
    ).toBeNull();
    expect(await graph.instance.getNode({ label: 'Task', id: 'task-cascade' })).toBeNull();
  });
});

describe('server-origin sprint.phaseChanged fanout', () => {
  it('emits the payload-blind reload hint on a phase update', async () => {
    const projectId = await seedProject();
    const sprintId = await seedLegacySprint(projectId);

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId },
      body: JSON.stringify({ phase: 'CONSTRUCTION' }),
    });
    expect(res.statusCode).toBe(200);

    // The hint deliberately carries NO phase — handlers re-fetch and act on
    // server state only (payload-blind invariant).
    expect(broadcastToSprintChannel).toHaveBeenCalledExactlyOnceWith(sprintId, {
      action: 'sprint.phaseChanged',
      sprintId,
    });
  });

  it('does NOT emit on non-phase updates', async () => {
    const projectId = await seedProject();
    const sprintId = await seedLegacySprint(projectId);

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { sprintId },
      body: JSON.stringify({ description: 'updated description' }),
    });
    expect(res.statusCode).toBe(200);
    expect(broadcastToSprintChannel).not.toHaveBeenCalled();
  });
});
