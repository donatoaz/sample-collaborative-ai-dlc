const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand, GetCommand } = require('@aws-sdk/lib-dynamodb');
const { SFNClient, SendTaskSuccessCommand } = require('@aws-sdk/client-sfn');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const { updateNode } = require('./shared/graph-ddb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sfn = new SFNClient({});
const lambda = new LambdaClient({});

// Dispatch mode — when 'agentcore' (Phase C of the ECS -> AgentCore migration,
// see docs/concepts/agent-compute-migration.md) the agent that asked the
// question has already torn down, so recording the answer must actively trigger
// the dispatcher to resume the sprint's AgentCore session. When 'ecs' (default)
// the blocked pool worker picks up the answer by polling, so this lambda does
// not invoke anything new — behavior is unchanged.
const AGENT_DISPATCH_MODE = process.env.AGENT_DISPATCH_MODE || 'ecs';
const AGENT_DISPATCHER_LAMBDA_NAME = process.env.AGENT_DISPATCHER_LAMBDA_NAME || '';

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

  // AgentCore resume trigger (Phase C): the asking agent has exited, so invoke
  // the dispatcher asynchronously (InvocationType:'Event') to re-invoke the
  // sprint's AgentCore session on the same runtimeSessionId. ECS mode skips this
  // (the pool worker resumes by polling QUESTIONS_TABLE).
  if (
    AGENT_DISPATCH_MODE === 'agentcore' &&
    AGENT_DISPATCHER_LAMBDA_NAME &&
    question.Item.sprintId
  ) {
    try {
      await lambda.send(
        new InvokeCommand({
          FunctionName: AGENT_DISPATCHER_LAMBDA_NAME,
          InvocationType: 'Event',
          Payload: Buffer.from(
            JSON.stringify({
              resume: true,
              sprintId: question.Item.sprintId,
              executionId: question.Item.executionId || '',
              questionId,
            }),
          ),
        }),
      );
    } catch (e) {
      console.error('Failed to trigger agent-dispatcher resume:', e.message);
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
