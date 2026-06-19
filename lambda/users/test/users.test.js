import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const NOW = new Date('2026-01-01T00:00:00.000Z');

// The handler delegates all graph access to ../shared/graph-ddb.js. We mock that
// module with an in-memory adjacency-list fake (see test/graph-ddb-fake.js), so
// these tests no longer need the Gremlin testcontainer — they exercise the same
// HAS_MEMBER add/list/role-change/remove round-trips against the fake. vi.hoisted
// makes the fake instance available inside the hoisted vi.mock factory.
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const claims = (sub) => ({ requestContext: { authorizer: { claims: { sub } } } });

// Seed a project with the given members. `members` is a map of userId -> role.
// Project node, each User node, and a HAS_MEMBER edge (carrying role) are all
// project-scoped. Mirrors the old gremlin seeding.
const seedProject = (members = {}) => {
  const projectId = randomUUID();
  const g = graph.instance;
  const pScope = `PROJECT#${projectId}`;
  g.seedNode(pScope, 'Project', projectId, { name: 'TestProject' });
  for (const [userId, role] of Object.entries(members)) {
    g.seedNode(pScope, 'User', userId, { email: `${userId}@x` });
    g.seedEdge(
      pScope,
      'HAS_MEMBER',
      { label: 'Project', id: projectId },
      { label: 'User', id: userId },
      { role },
    );
  }
  return projectId;
};

const call = (httpMethod, projectId, { userId, sub, body } = {}) =>
  handler({
    httpMethod,
    pathParameters: { projectId, userId },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(sub ? claims(sub) : { requestContext: {} }),
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('auth', () => {
  it('returns 401 when sub is missing', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });
    const res = await call('GET', projectId);
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /projects/:projectId/members', () => {
  it('lists members with their roles', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner', [member]: 'member' });

    const res = await call('GET', projectId, { sub: owner });
    expect(res.statusCode).toBe(200);
    const members = JSON.parse(res.body);
    expect(members).toHaveLength(2);
    expect(members).toContainEqual({ userId: owner, email: `${owner}@x`, role: 'owner' });
    expect(members).toContainEqual({ userId: member, email: `${member}@x`, role: 'member' });
  });

  it('returns 403 when requester is not a member', async () => {
    const owner = `u-${randomUUID()}`;
    const stranger = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('GET', projectId, { sub: stranger });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /projects/:projectId/members', () => {
  it('lets an owner add a member with a default role', async () => {
    const owner = `u-${randomUUID()}`;
    const newUser = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('POST', projectId, {
      sub: owner,
      body: { userId: newUser, email: `${newUser}@x` },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ projectId, userId: newUser, role: 'member' });

    // Confirm it shows up in the listing.
    const list = await call('GET', projectId, { sub: owner });
    expect(JSON.parse(list.body)).toContainEqual({
      userId: newUser,
      email: `${newUser}@x`,
      role: 'member',
    });
  });

  it('rejects an add from a non-manager (member) with 403', async () => {
    const member = `u-${randomUUID()}`;
    const newUser = `u-${randomUUID()}`;
    const projectId = seedProject({ [member]: 'member' });

    const res = await call('POST', projectId, { sub: member, body: { userId: newUser } });
    expect(res.statusCode).toBe(403);
  });

  it('requires userId', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('POST', projectId, { sub: owner, body: { role: 'member' } });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an invalid role', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('POST', projectId, {
      sub: owner,
      body: { userId: `u-${randomUUID()}`, role: 'superuser' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('only an owner may assign the owner role', async () => {
    const admin = `u-${randomUUID()}`;
    const projectId = seedProject({ [admin]: 'admin' });

    const res = await call('POST', projectId, {
      sub: admin,
      body: { userId: `u-${randomUUID()}`, role: 'owner' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('an admin can only add plain members', async () => {
    const admin = `u-${randomUUID()}`;
    const projectId = seedProject({ [admin]: 'admin' });

    const res = await call('POST', projectId, {
      sub: admin,
      body: { userId: `u-${randomUUID()}`, role: 'admin' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects adding an existing member with 409', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner', [member]: 'member' });

    const res = await call('POST', projectId, { sub: owner, body: { userId: member } });
    expect(res.statusCode).toBe(409);
  });
});

describe('PUT /projects/:projectId/members/:userId (change role)', () => {
  it('lets an owner change a member role in place', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner', [member]: 'member' });

    const res = await call('PUT', projectId, {
      sub: owner,
      userId: member,
      body: { role: 'admin' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ projectId, userId: member, role: 'admin' });

    // The change is reflected in the listing (edge role updated in place).
    const list = await call('GET', projectId, { sub: owner });
    expect(JSON.parse(list.body)).toContainEqual({
      userId: member,
      email: `${member}@x`,
      role: 'admin',
    });
  });

  it('rejects an invalid role', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner', [member]: 'member' });

    const res = await call('PUT', projectId, {
      sub: owner,
      userId: member,
      body: { role: 'nope' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('prevents demoting the last owner', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('PUT', projectId, {
      sub: owner,
      userId: owner,
      body: { role: 'member' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('last owner');
  });

  it('an admin cannot change the role of another admin', async () => {
    const admin = `u-${randomUUID()}`;
    const otherAdmin = `u-${randomUUID()}`;
    const projectId = seedProject({ [admin]: 'admin', [otherAdmin]: 'admin' });

    const res = await call('PUT', projectId, {
      sub: admin,
      userId: otherAdmin,
      body: { role: 'member' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('DELETE /projects/:projectId/members/:userId', () => {
  it('lets an owner remove a member', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner', [member]: 'member' });

    const res = await call('DELETE', projectId, { sub: owner, userId: member });
    expect(res.statusCode).toBe(204);

    const list = await call('GET', projectId, { sub: owner });
    const members = JSON.parse(list.body);
    expect(members.map((m) => m.userId)).not.toContain(member);
  });

  it('prevents removing the last owner', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });

    const res = await call('DELETE', projectId, { sub: owner, userId: owner });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('last owner');
  });

  it('an admin cannot remove an owner', async () => {
    const admin = `u-${randomUUID()}`;
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [admin]: 'admin', [owner]: 'owner' });

    const res = await call('DELETE', projectId, { sub: admin, userId: owner });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a delete from a non-manager (member) with 403', async () => {
    const member = `u-${randomUUID()}`;
    const other = `u-${randomUUID()}`;
    const projectId = seedProject({ [member]: 'member', [other]: 'member' });

    const res = await call('DELETE', projectId, { sub: member, userId: other });
    expect(res.statusCode).toBe(403);
  });
});

describe('unsupported methods', () => {
  it('returns 405', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = seedProject({ [owner]: 'owner' });
    const res = await call('PATCH', projectId, { sub: owner });
    expect(res.statusCode).toBe(405);
  });
});
