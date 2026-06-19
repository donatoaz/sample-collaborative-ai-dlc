// Shared traversal/projection helpers for the tracker provider abstraction
// (issue #194). Two lambdas read TrackerBinding nodes into the same
// camelCase API shape:
//
//   1. lambda/projects — GET /projects[/{id}] folds bindings inline so the
//      list/single endpoints answer in one round-trip.
//
//   2. lambda/trackers — GET /projects/{id}/trackers and DELETE/issue routes
//      that resolve a single binding from a path parameter.
//
// Keeping the projection mapper + the read helpers here means both lambdas
// produce identical wire shapes and the projection logic doesn't drift.
//
// Migrated from Gremlin/Neptune to the DynamoDB graph store (graph-ddb).
// The old anonymous fold-step (composed into a project traversal) is gone:
// callers now call `fetchProjectTrackers` and get a plain array back.

import { getNeighbors, getEdges } from './graph-ddb.js';

// Coerce a stored TrackerBinding node into the camelCase API shape. graph-ddb
// returns nodes as plain { id, label, ...props } objects, so this is a straight
// property read (no valueMap array-unwrapping like the Gremlin path), with the
// snake_case storage keys mapped to camelCase and missing values nulled out.
export const mapBinding = (n) => ({
  id: n.id ?? null,
  provider: n.provider ?? null,
  instance: n.instance || null,
  externalProjectKey: n.external_project_key || null,
  displayName: n.display_name || null,
  createdAt: n.created_at || null,
  createdBy: n.created_by || null,
});

// Fetch every TrackerBinding linked to a project via HAS_TRACKER, projected
// into the camelCase API shape. Replaces the old `projectTrackersFoldStep`
// anonymous Gremlin step — callers get an array back instead of composing it
// into a larger traversal. Returns [] when the project has no HAS_TRACKER edges.
export const fetchProjectTrackers = async (projectId) => {
  const { nodes } = await getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_TRACKER',
  });
  return nodes.filter((n) => n.label === 'TrackerBinding').map(mapBinding);
};

// Fetch a project member's role. Returns the role string when the user is a
// member, or null otherwise. Used by every /projects/{projectId}/... gate.
// The role lives on the HAS_MEMBER edge, so we read the edge directly rather
// than round-tripping the User node.
export const fetchMembershipRole = async (projectId, userId) => {
  const edges = await getEdges({ projectId });
  const edge = edges.find(
    (e) => e.edgeLabel === 'HAS_MEMBER' && e.fromId === projectId && e.toId === userId,
  );
  if (!edge) return null;
  return edge.role || 'member';
};
