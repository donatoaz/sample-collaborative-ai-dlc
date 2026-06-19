const { randomUUID } = require('crypto');
const { buildResponse } = require('./shared/response');
const {
  getNode,
  listNodes,
  addNode,
  updateNode,
  deleteNode,
  addEdge,
} = require('./shared/graph-ddb');

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

const mapReq = (n) => ({
  id: n.id || '',
  title: n.title || '',
  description: n.description || '',
  acceptanceCriteria: n.acceptance_criteria || '',
  sprintId: n.sprint_id || '',
});

exports.handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, requirementId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (requirementId) {
          const req = await getNode({ label: 'Requirement', id: requirementId });
          if (!req) return res(404, { error: 'Requirement not found' });
          return res(200, mapReq(req));
        }
        const list = await listNodes({ sprintId, label: 'Requirement' });
        return res(200, list.map(mapReq));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();

        await addNode({
          scope: { sprintId },
          label: 'Requirement',
          id,
          properties: {
            title: data.title,
            description: data.description || '',
            acceptance_criteria: data.acceptanceCriteria || '',
            sprint_id: sprintId,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'Requirement', id },
        });

        // CARRIED_FROM edge if carrying from another sprint. This edge crosses
        // sprints, but is anchored to the new requirement's sprint partition.
        if (data.carriedFromId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'CARRIED_FROM',
            from: { label: 'Requirement', id },
            to: { label: 'Requirement', id: data.carriedFromId },
          });
        }

        return res(201, {
          id,
          title: data.title,
          description: data.description || '',
          acceptanceCriteria: data.acceptanceCriteria || '',
          sprintId,
        });
      }

      case 'PUT': {
        const data = JSON.parse(body);
        const props = {};
        if (data.title) props.title = data.title;
        if (data.description !== undefined) props.description = data.description;
        if (data.acceptanceCriteria !== undefined)
          props.acceptance_criteria = data.acceptanceCriteria;
        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'Requirement', id: requirementId, properties: props });
        }
        const updated = await getNode({ label: 'Requirement', id: requirementId });
        return res(200, mapReq(updated));
      }

      case 'DELETE': {
        await deleteNode({ label: 'Requirement', id: requirementId });
        return res(204, {});
      }

      default:
        return res(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return res(500, { error: 'Internal server error' });
  }
};
