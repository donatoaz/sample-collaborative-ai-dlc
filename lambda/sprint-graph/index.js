import { buildResponse } from '../shared/response.js';
import { getSprintGraph } from '../shared/graph-ddb.js';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

// Structural edges anchor nodes to the sprint; they are filtered out of the
// rendered graph (only semantic edges between artifacts are shown). HAS_MESSAGE
// (Discussion -> DiscussionMessage) is also dropped since DiscussionMessage
// nodes are excluded from the rendered node set.
const STRUCTURAL_EDGES = new Set([
  'CONTAINS',
  'HAS_REVIEW',
  'HAS_PR',
  'HAS_AGENT_RUN',
  'HAS_DISCUSSION',
  'HAS_MESSAGE',
]);

// Derive the display label the way the old Gremlin coalesce() did:
// title, else entity_title, else file_path, else agent_type, else status,
// else '(unnamed)'.
const displayLabel = (n) =>
  n.title || n.entity_title || n.file_path || n.agent_type || n.status || '(unnamed)';

export const handler = async (event) => {
  const res = buildResponse(event, { methods: 'GET,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { sprintId } = event.pathParameters || {};

    // The sprint partition holds every node CONTAINS/HAS_REVIEW/HAS_PR/
    // HAS_AGENT_RUN/HAS_DISCUSSION-anchored to the sprint, plus the canonical
    // (EOUT) edges between them. getSprintGraph also prepends the Sprint node
    // itself. Discussion threads are shown (linked to their anchors by
    // DISCUSSES); DiscussionMessage nodes are excluded — clutter.
    const { nodes: rawNodes, edges: rawEdges } = await getSprintGraph({ sprintId });

    // Drop the Sprint node — the old union() walked OUT of the sprint and never
    // included the Sprint vertex itself in the node set. Also drop
    // DiscussionMessage nodes (shown only inside a discussion thread, not on
    // the sprint graph).
    const contained = rawNodes.filter(
      (n) => !(n.label === 'Sprint' && n.id === sprintId) && n.label !== 'DiscussionMessage',
    );
    const nodeIds = new Set(contained.map((n) => n.id));

    const nodes = contained.map((n) => {
      // eslint-disable-next-line no-unused-vars
      const { id, label, ...data } = n;
      return { id: n.id, type: n.label, label: displayLabel(n), ...data };
    });

    const edges = rawEdges
      .filter(
        (e) => !STRUCTURAL_EDGES.has(e.label) && nodeIds.has(e.source) && nodeIds.has(e.target),
      )
      .map((e) => ({ source: e.source, target: e.target, label: e.label }));

    return res(200, { nodes, edges });
  } catch (err) {
    console.error('Error:', err);
    return res(500, { error: 'Internal server error' });
  }
};
