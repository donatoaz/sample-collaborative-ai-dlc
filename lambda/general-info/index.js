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

const mapInfo = (n) => ({
  id: n.id || '',
  type: n.type || '',
  title: n.title || '',
  content: n.content || '',
  sprintId: n.sprint_id || '',
  createdAt: n.createdAt || '',
});

exports.handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, infoId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (infoId) {
          const info = await getNode({ label: 'GeneralInfo', id: infoId });
          if (!info) return res(404, { error: 'GeneralInfo not found' });
          return res(200, mapInfo(info));
        }
        const list = await listNodes({ sprintId, label: 'GeneralInfo' });
        return res(200, list.map(mapInfo));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const now = new Date().toISOString();

        await addNode({
          scope: { sprintId },
          label: 'GeneralInfo',
          id,
          properties: {
            type: data.type,
            title: data.title,
            content: data.content || '',
            sprint_id: sprintId,
            createdAt: now,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'GeneralInfo', id },
        });

        return res(201, {
          id,
          type: data.type,
          title: data.title,
          content: data.content || '',
          sprintId,
          createdAt: now,
        });
      }

      case 'PUT': {
        const data = JSON.parse(body);
        const props = {};
        if (data.type) props.type = data.type;
        if (data.title) props.title = data.title;
        if (data.content !== undefined) props.content = data.content;
        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'GeneralInfo', id: infoId, properties: props });
        }
        const updated = await getNode({ label: 'GeneralInfo', id: infoId });
        return res(200, mapInfo(updated));
      }

      case 'DELETE': {
        await deleteNode({ label: 'GeneralInfo', id: infoId });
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
