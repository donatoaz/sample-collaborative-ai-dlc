import { randomUUID } from 'node:crypto';
import { buildResponse } from '../shared/response.js';
import { listNodes, addNode, addEdge } from '../shared/graph-ddb.js';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

const mapEvent = (n) => ({
  id: n.id || '',
  type: n.type || '',
  title: n.title || '',
  detail: n.detail || '',
  userId: n.user_id || '',
  userName: n.user_name || '',
  timestamp: n.timestamp || '',
  sprintId: n.sprint_id || '',
  questionId: n.question_id || '',
});

export const handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        const list = await listNodes({ sprintId, label: 'TimelineEvent' });
        // Order by timestamp desc — DynamoDB Query returns sort-key order, so the
        // ordering the Gremlin .order().by('timestamp', desc) gave is reproduced
        // here app-side.
        list.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        return res(200, list.map(mapEvent));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const timestamp = data.timestamp || new Date().toISOString();

        await addNode({
          scope: { sprintId },
          label: 'TimelineEvent',
          id,
          properties: {
            type: data.type,
            title: data.title,
            detail: data.detail || '',
            user_id: data.userId || '',
            user_name: data.userName || '',
            timestamp,
            sprint_id: sprintId,
            question_id: data.questionId || '',
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'HAS_TIMELINE_EVENT',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'TimelineEvent', id },
        });

        return res(201, {
          id,
          type: data.type,
          title: data.title,
          detail: data.detail || '',
          userId: data.userId || '',
          userName: data.userName || '',
          timestamp,
          sprintId,
          questionId: data.questionId || '',
        });
      }

      default:
        return res(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return res(500, { error: 'Internal server error' });
  }
};
