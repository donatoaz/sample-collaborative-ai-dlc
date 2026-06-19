const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand, GetCommand } = require('@aws-sdk/lib-dynamodb');
const { SFNClient, SendTaskSuccessCommand } = require('@aws-sdk/client-sfn');
const { updateNode } = require('./shared/graph-ddb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sfn = new SFNClient({});

exports.handler = async (event) => {
  const { questionId, structuredAnswer, answeredBy } = JSON.parse(event.body || event);

  const question = await ddb.send(
    new GetCommand({
      TableName: process.env.QUESTIONS_TABLE,
      Key: { questionId },
    }),
  );

  if (!question.Item || question.Item.status !== 'pending') {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'Question not found or already answered' }),
    };
  }

  const structuredAnswerJson =
    typeof structuredAnswer === 'string' ? structuredAnswer : JSON.stringify(structuredAnswer);

  await ddb.send(
    new UpdateCommand({
      TableName: process.env.QUESTIONS_TABLE,
      Key: { questionId },
      UpdateExpression:
        'SET #status = :status, structuredAnswer = :structuredAnswer, answeredBy = :answeredBy, answeredAt = :answeredAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': 'answered',
        ':structuredAnswer': structuredAnswerJson,
        ':answeredBy': answeredBy,
        ':answeredAt': Date.now(),
      },
    }),
  );

  // Update Sprint status back to running
  if (question.Item.sprintId) {
    try {
      await updateNode({
        label: 'Sprint',
        id: question.Item.sprintId,
        properties: { current_agent_status: 'running' },
      });
    } catch (e) {
      console.error('Failed to update Sprint status:', e.message);
    }
  }

  if (question.Item.taskToken) {
    await sfn.send(
      new SendTaskSuccessCommand({
        taskToken: question.Item.taskToken,
        output: JSON.stringify({ questionId, structuredAnswer: structuredAnswerJson }),
      }),
    );
  }

  return { statusCode: 200, body: JSON.stringify({ success: true }) };
};
