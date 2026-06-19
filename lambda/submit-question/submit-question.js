const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} = require('@aws-sdk/client-apigatewaymanagementapi');
const { addNode, updateNode, addEdge } = require('./shared/graph-ddb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

exports.handler = async (event) => {
  const { questionId, agentTaskId, taskToken, questions, projectId, sprintId } = JSON.parse(
    event.body || event,
  );

  await ddb.send(
    new PutCommand({
      TableName: process.env.QUESTIONS_TABLE,
      Item: {
        questionId,
        agentTaskId,
        taskToken,
        questions,
        projectId,
        sprintId: sprintId || null,
        status: 'pending',
        createdAt: Date.now(),
      },
    }),
  );

  // Update Sprint status + create timeline event in the graph store.
  if (sprintId) {
    try {
      // Mark sprint as waiting for user input
      await updateNode({
        label: 'Sprint',
        id: sprintId,
        properties: { current_agent_status: 'waiting' },
      });
      // Create timeline event (once, server-side — avoids per-client duplicates)
      const teId = `te-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timestamp = new Date().toISOString();
      await addNode({
        scope: { sprintId },
        label: 'TimelineEvent',
        id: teId,
        properties: {
          type: 'question_asked',
          title: 'Agent asked a question',
          detail: '',
          user_id: '',
          user_name: '',
          timestamp,
          sprint_id: sprintId,
          question_id: questionId,
        },
      });
      await addEdge({
        scope: { sprintId },
        edgeLabel: 'HAS_TIMELINE_EVENT',
        from: { label: 'Sprint', id: sprintId },
        to: { label: 'TimelineEvent', id: teId },
      });
    } catch (e) {
      console.error('Failed to update graph store:', e.message);
    }
  }

  // Broadcast to connected users — include structured questions for immediate UI rendering
  const wsClient = new ApiGatewayManagementApiClient({ endpoint: process.env.WEBSOCKET_ENDPOINT });
  const connections = await getSprintConnections(sprintId);

  // Parse questions for broadcast (stored as JSON string from MCP tool)
  const parsedQuestions = typeof questions === 'string' ? JSON.parse(questions) : questions;

  await Promise.all(
    connections.map((connId) =>
      wsClient
        .send(
          new PostToConnectionCommand({
            ConnectionId: connId,
            Data: JSON.stringify({
              type: 'agent.question',
              questionId,
              questions: parsedQuestions,
              agentTaskId,
              sprintId,
            }),
          }),
        )
        .catch(() => {}),
    ),
  );

  return { statusCode: 200, body: JSON.stringify({ questionId }) };
};

async function getSprintConnections(sprintId) {
  // Query connections by documentId (sprint:sprintId) using GSI
  const result = await ddb.send(
    new QueryCommand({
      TableName: process.env.CONNECTIONS_TABLE,
      IndexName: 'DocumentIdIndex',
      KeyConditionExpression: 'documentId = :docId',
      ExpressionAttributeValues: { ':docId': `sprint:${sprintId}` },
    }),
  );
  // Never target connections whose scope token has expired.
  // Inline copy of shared/realtime-token.js#isTokenLive — this lambda is
  // zip-packaged without bundling, so it cannot import lambda/shared.
  // Rows without tokenExp are pre-enforcement legacy rows (TTL ≤1h) — allow.
  const nowMs = Date.now();
  return (result.Items || [])
    .filter((item) => {
      const exp = Number(item.tokenExp);
      return !item.tokenExp || !Number.isFinite(exp) || exp * 1000 > nowMs;
    })
    .map((item) => item.connectionId);
}
