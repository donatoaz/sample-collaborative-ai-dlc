// Shared core for the tracker provider abstraction migration (issue #194).
//
// Two callers consume this:
//
//   1. lambda/migrate-tracker-fields — bulk admin lambda that walks every
//      project + sprint in the graph. Invoked via `aws lambda invoke`.
//
//   2. lambda/projects — per-project endpoint POST /projects/{id}/migrate-tracker
//      triggered by the "Migrate" card in ProjectSettings, scoped to one
//      project (and its sprints) at a time.
//
// Both call into the same logic to avoid drift. Both are idempotent — they
// only touch Sprint nodes with `issue_number` set + `tracker_provider`
// unset, and Project nodes with `issue_integration_enabled='true'` +
// no outgoing HAS_TRACKER edge. Re-running does nothing.
//
// Migrated from Gremlin/Neptune to the DynamoDB graph store (graph-ddb). The
// whole-label scans the Gremlin version performed are now `findNodes` Queries
// (GSI2 by label) followed by app-side predicate filtering — the same
// fetch-then-filter shape, bounded to one label.

import { randomUUID } from 'node:crypto';
import { findNodes, getNeighbors, addNode, addEdge, updateNode } from './graph-ddb.js';

const trackerBindingFor = (gitRepo) => ({
  id: randomUUID(),
  provider: 'github-issues',
  instance: 'public',
  external_project_key: gitRepo,
  display_name: gitRepo,
  created_at: new Date().toISOString(),
  created_by: 'migration:tracker-fields',
});

// Add a synthetic TrackerBinding node + HAS_TRACKER edge on a Project.
// Caller is responsible for having checked the project actually needs the
// migration; this method is unconditional. Both the node and the edge are
// project-scoped.
const addSyntheticTrackerBinding = async (projectId, gitRepo) => {
  const binding = trackerBindingFor(gitRepo);
  await addNode({
    scope: { projectId },
    label: 'TrackerBinding',
    id: binding.id,
    properties: {
      provider: binding.provider,
      instance: binding.instance,
      external_project_key: binding.external_project_key,
      display_name: binding.display_name,
      created_at: binding.created_at,
      created_by: binding.created_by,
    },
  });
  await addEdge({
    scope: { projectId },
    edgeLabel: 'HAS_TRACKER',
    from: { label: 'Project', id: projectId },
    to: { label: 'TrackerBinding', id: binding.id },
  });
};

// Backfill the polymorphic tracker_* properties on a single Sprint node from
// its legacy issue_number/issue_url. Caller passes the Sprint's id and the
// parent project's git_repo (used as externalProjectKey).
const backfillSprintTrackerFields = async (sprintId, issueNumber, issueUrl, externalProjectKey) => {
  await updateNode({
    label: 'Sprint',
    id: sprintId,
    properties: {
      tracker_provider: 'github-issues',
      tracker_instance: 'public',
      tracker_external_project_key: externalProjectKey || '',
      tracker_resource_type: 'issue',
      tracker_resource_id: issueNumber,
      tracker_resource_url: issueUrl || '',
    },
  });
};

// Does a project have any outgoing HAS_TRACKER edge? App-side check that
// replaces the Gremlin `where(not(outE('HAS_TRACKER')))` predicate.
const hasTrackerEdge = async (projectId) => {
  const { edges } = await getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_TRACKER',
  });
  return edges.length > 0;
};

// Returns Project nodes that still need a synthetic TrackerBinding
// (issue_integration_enabled='true' AND no outgoing HAS_TRACKER). Optionally
// scoped to a single projectId for the per-project endpoint. The HAS_TRACKER
// absence check is done per-candidate app-side (no whole-graph predicate).
const findProjectsNeedingMigration = async (projectId) => {
  const candidates = await findNodes({
    label: 'Project',
    property: 'issue_integration_enabled',
    value: 'true',
  });
  const scoped = projectId ? candidates.filter((p) => p.id === projectId) : candidates;

  const out = [];
  for (const project of scoped) {
    if (await hasTrackerEdge(project.id)) continue;
    out.push(project);
  }
  return out;
};

// Returns {sprint, project} pairs for Sprint nodes that still need tracker_*
// backfill (issue_number set AND tracker_provider unset/empty). Optionally
// scoped to all sprints under a single projectId. Each sprint's parent project
// is resolved via the reverse HAS_SPRINT edge — the analogue of the Gremlin
// `project('sprint','project').by(in_('HAS_SPRINT'))` join.
const findSprintsNeedingMigration = async (projectId) => {
  let sprints;
  if (projectId) {
    const { nodes } = await getNeighbors({
      label: 'Project',
      id: projectId,
      direction: 'out',
      edgeLabel: 'HAS_SPRINT',
    });
    sprints = nodes.filter((n) => n.label === 'Sprint');
  } else {
    sprints = await findNodes({ label: 'Sprint' });
  }

  // App-side predicate: issue_number present AND tracker_provider absent/empty.
  const needing = sprints.filter(
    (s) =>
      s.issue_number !== undefined &&
      s.issue_number !== '' &&
      (s.tracker_provider === undefined || s.tracker_provider === ''),
  );

  const out = [];
  for (const sprint of needing) {
    // Resolve the owning project via the reverse HAS_SPRINT edge so we can
    // read its git_repo for externalProjectKey.
    const { nodes } = await getNeighbors({
      label: 'Sprint',
      id: sprint.id,
      direction: 'in',
      edgeLabel: 'HAS_SPRINT',
    });
    const project = nodes.find((n) => n.label === 'Project') || null;
    out.push({ sprint, project });
  }
  return out;
};

// Run the migration. When projectId is provided, scoped to that project.
// When omitted, runs across the whole graph (admin/bulk path).
//
// Returns { dryRun, projects: {candidates, applied}, sprints: {candidates, applied} }.
export const runTrackerMigration = async ({ projectId, dryRun = false } = {}) => {
  // Independent reads — fire concurrently. Both walk disjoint slices of the
  // graph (Project vs Sprint nodes), so there's no ordering requirement.
  const [projectRows, sprintRows] = await Promise.all([
    findProjectsNeedingMigration(projectId),
    findSprintsNeedingMigration(projectId),
  ]);

  const result = {
    dryRun,
    projects: { candidates: projectRows.length, applied: 0 },
    sprints: { candidates: sprintRows.length, applied: 0 },
  };

  if (dryRun) return result;

  for (const project of projectRows) {
    const pid = project.id;
    const gitRepo = project.git_repo || '';
    if (!pid) continue;
    await addSyntheticTrackerBinding(pid, gitRepo);
    result.projects.applied++;
  }

  for (const { sprint, project } of sprintRows) {
    const sprintId = sprint.id;
    const issueNumber = sprint.issue_number || '';
    const issueUrl = sprint.issue_url || '';
    const externalProjectKey = project?.git_repo || '';
    if (!sprintId || !issueNumber) continue;
    await backfillSprintTrackerFields(sprintId, issueNumber, issueUrl, externalProjectKey);
    result.sprints.applied++;
  }

  return result;
};
