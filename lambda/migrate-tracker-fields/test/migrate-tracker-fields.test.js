import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const NOW = new Date('2026-05-28T00:00:00.000Z');

// The handler delegates all graph access to ../shared/graph-ddb.js (via the
// shared tracker-migration core). We mock that module with an in-memory
// adjacency-list fake (see test/graph-ddb-fake.js) so the test no longer needs
// the Gremlin testcontainer.
const graph = vi.hoisted(() => {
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

const seedLegacyProject = async ({
  gitRepo = 'acme/widgets',
  issueIntegrationEnabled = true,
} = {}) => {
  const id = randomUUID();
  graph.instance.seedNode(`PROJECT#${id}`, 'Project', id, {
    name: `P-${id.slice(0, 8)}`,
    git_provider: 'github',
    git_repo: gitRepo,
    agent_cli: 'kiro',
    issue_integration_enabled: issueIntegrationEnabled ? 'true' : 'false',
    created_at: NOW.toISOString(),
  });
  return id;
};

const seedLegacySprint = async (projectId, { issueNumber = '17', issueUrl = '' } = {}) => {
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

const sprintProperty = async (sprintId, key) => {
  const sprint = await graph.instance.getNode({ label: 'Sprint', id: sprintId });
  return sprint?.[key];
};

const projectTrackerCount = async (projectId) => {
  const { edges } = await graph.instance.module.getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_TRACKER',
  });
  return edges.length;
};

describe('handler', () => {
  it('migrates legacy projects + sprints and is idempotent', async () => {
    // Two legacy projects, each with two sprints linked to issues, plus a
    // sprint with no issue (must not be touched).
    const p1 = await seedLegacyProject({ gitRepo: 'acme/one' });
    const p2 = await seedLegacyProject({ gitRepo: 'acme/two' });
    const s1 = await seedLegacySprint(p1, {
      issueNumber: '10',
      issueUrl: 'https://github.com/acme/one/issues/10',
    });
    const s2 = await seedLegacySprint(p1, {
      issueNumber: '11',
      issueUrl: 'https://github.com/acme/one/issues/11',
    });
    const s3 = await seedLegacySprint(p2, {
      issueNumber: '20',
      issueUrl: 'https://github.com/acme/two/issues/20',
    });
    // Sprint without an issue link — not a candidate.
    await seedLegacySprint(p2, { issueNumber: '', issueUrl: '' });

    const first = await handler({});
    expect(first).toEqual({
      dryRun: false,
      projects: { candidates: 2, applied: 2 },
      sprints: { candidates: 3, applied: 3 },
    });

    // Each project now has one HAS_TRACKER edge.
    expect(await projectTrackerCount(p1)).toBe(1);
    expect(await projectTrackerCount(p2)).toBe(1);

    // Each migrated sprint has the polymorphic fields populated.
    expect(await sprintProperty(s1, 'tracker_provider')).toBe('github-issues');
    expect(await sprintProperty(s1, 'tracker_resource_id')).toBe('10');
    expect(await sprintProperty(s1, 'tracker_external_project_key')).toBe('acme/one');
    expect(await sprintProperty(s2, 'tracker_resource_id')).toBe('11');
    expect(await sprintProperty(s3, 'tracker_external_project_key')).toBe('acme/two');

    // Re-running is a no-op.
    const second = await handler({});
    expect(second).toEqual({
      dryRun: false,
      projects: { candidates: 0, applied: 0 },
      sprints: { candidates: 0, applied: 0 },
    });
  });

  it('dryRun reports candidates without writing', async () => {
    const p = await seedLegacyProject({ gitRepo: 'acme/dry' });
    await seedLegacySprint(p, { issueNumber: '5' });

    const result = await handler({ dryRun: true });
    expect(result).toEqual({
      dryRun: true,
      projects: { candidates: 1, applied: 0 },
      sprints: { candidates: 1, applied: 0 },
    });

    // Confirm nothing changed.
    expect(await projectTrackerCount(p)).toBe(0);
  });

  it('skips projects that already have a HAS_TRACKER edge', async () => {
    // Project that's already on the new shape — should not be re-migrated.
    const p = await seedLegacyProject({ gitRepo: 'acme/already' });
    const bindingId = randomUUID();
    const pScope = `PROJECT#${p}`;
    graph.instance.seedNode(pScope, 'TrackerBinding', bindingId, {
      provider: 'github-issues',
      instance: 'public',
      external_project_key: 'acme/already',
      display_name: 'acme/already',
    });
    graph.instance.seedEdge(
      pScope,
      'HAS_TRACKER',
      { label: 'Project', id: p },
      { label: 'TrackerBinding', id: bindingId },
    );

    const result = await handler({});
    expect(result.projects.candidates).toBe(0);
    expect(await projectTrackerCount(p)).toBe(1);
  });
});
