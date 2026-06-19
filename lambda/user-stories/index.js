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

const mapStory = (n) => ({
  id: n.id || '',
  title: n.title || '',
  description: n.description || '',
  storyPoints: n.story_points || 0,
  sprintId: n.sprint_id || '',
});

exports.handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, storyId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (storyId) {
          const story = await getNode({ label: 'UserStory', id: storyId });
          if (!story) return res(404, { error: 'User story not found' });
          return res(200, mapStory(story));
        }
        const list = await listNodes({ sprintId, label: 'UserStory' });
        return res(200, list.map(mapStory));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();

        await addNode({
          scope: { sprintId },
          label: 'UserStory',
          id,
          properties: {
            title: data.title,
            description: data.description || '',
            story_points: data.storyPoints || 0,
            sprint_id: sprintId,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'UserStory', id },
        });

        // BREAKS_INTO from Requirement
        if (data.requirementId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'BREAKS_INTO',
            from: { label: 'Requirement', id: data.requirementId },
            to: { label: 'UserStory', id },
          });
        }

        return res(201, {
          id,
          title: data.title,
          description: data.description || '',
          storyPoints: data.storyPoints || 0,
          sprintId,
        });
      }

      case 'PUT': {
        const data = JSON.parse(body);
        const props = {};
        if (data.title) props.title = data.title;
        if (data.description !== undefined) props.description = data.description;
        if (data.storyPoints !== undefined) props.story_points = data.storyPoints;
        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'UserStory', id: storyId, properties: props });
        }
        const updated = await getNode({ label: 'UserStory', id: storyId });
        return res(200, mapStory(updated));
      }

      case 'DELETE': {
        await deleteNode({ label: 'UserStory', id: storyId });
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
