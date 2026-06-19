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

const mapCodeFile = (n) => ({
  id: n.id || '',
  filePath: n.file_path || '',
  repository: n.repository || '',
  commitRef: n.commit_ref || '',
  summary: n.summary || '',
  sprintId: n.sprint_id || '',
});

exports.handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, codeFileId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (codeFileId) {
          const cf = await getNode({ label: 'CodeFile', id: codeFileId });
          if (!cf) return res(404, { error: 'Code file not found' });
          return res(200, mapCodeFile(cf));
        }
        const list = await listNodes({ sprintId, label: 'CodeFile' });
        return res(200, list.map(mapCodeFile));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();

        await addNode({
          scope: { sprintId },
          label: 'CodeFile',
          id,
          properties: {
            file_path: data.filePath,
            repository: data.repository || '',
            commit_ref: data.commitRef || '',
            summary: data.summary || '',
            sprint_id: sprintId,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'CodeFile', id },
        });

        // IMPLEMENTED_BY from Task
        if (data.taskId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'IMPLEMENTED_BY',
            from: { label: 'Task', id: data.taskId },
            to: { label: 'CodeFile', id },
          });
        }
        // IMPLEMENTED_BY shortcut from UserStory
        if (data.userStoryId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'IMPLEMENTED_BY',
            from: { label: 'UserStory', id: data.userStoryId },
            to: { label: 'CodeFile', id },
          });
        }

        return res(201, {
          id,
          filePath: data.filePath,
          repository: data.repository || '',
          commitRef: data.commitRef || '',
          summary: data.summary || '',
          sprintId,
        });
      }

      case 'PUT': {
        // Update individual properties on existing CodeFile
        const data = JSON.parse(body);
        const props = {};
        if (data.filePath) props.file_path = data.filePath;
        if (data.repository !== undefined) props.repository = data.repository;
        if (data.commitRef !== undefined) props.commit_ref = data.commitRef;
        if (data.summary !== undefined) props.summary = data.summary;
        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'CodeFile', id: codeFileId, properties: props });
        }
        const updated = await getNode({ label: 'CodeFile', id: codeFileId });
        return res(200, mapCodeFile(updated));
      }

      case 'DELETE': {
        await deleteNode({ label: 'CodeFile', id: codeFileId });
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
