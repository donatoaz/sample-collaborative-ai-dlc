import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { buildResponse } from '../shared/response.js';
import { getNode, listNodes, addNode, updateNode, addEdge } from '../shared/graph-ddb.js';
import { broadcastToSprintChannel } from '../shared/ws-fanout.js';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Responder identity comes from the Cognito User Pools authorizer so it is
// authoritative — clients cannot spoof who answered a question.
const getResponder = (event) => {
  const claims = event?.requestContext?.authorizer?.claims || {};
  const sub = claims.sub || '';
  const displayName = claims['custom:display_name'] || claims.email || '';
  return { sub, displayName };
};

const mapQuestion = (n) => {
  const questionsRaw = n.questions || '[]';
  const structuredAnswerRaw = n.structured_answer || '';
  const draftAnswerRaw = n.draft_answer || '';

  let questions;
  try {
    questions = JSON.parse(questionsRaw);
  } catch {
    questions = [];
  }

  let structuredAnswer;
  try {
    structuredAnswer = structuredAnswerRaw ? JSON.parse(structuredAnswerRaw) : undefined;
  } catch {
    structuredAnswer = undefined;
  }

  let draftAnswer;
  try {
    draftAnswer = draftAnswerRaw ? JSON.parse(draftAnswerRaw) : undefined;
  } catch {
    draftAnswer = undefined;
  }

  return {
    id: n.id || '',
    agent: n.agent || '',
    questions,
    structuredAnswer,
    draftAnswer,
    sprintId: n.sprint_id || '',
    createdAt: n.created_at || '',
    answeredBy: n.answered_by || '',
    answeredByName: n.answered_by_name || '',
    answeredAt: n.answered_at || '',
  };
};

export const handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, questionId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (questionId) {
          const q = await getNode({ label: 'Question', id: questionId });
          if (!q) return res(404, { error: 'Question not found' });
          return res(200, mapQuestion(q));
        }
        const list = await listNodes({ sprintId, label: 'Question' });
        return res(200, list.map(mapQuestion));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const questionsJson = JSON.stringify(data.questions);

        await addNode({
          scope: { sprintId },
          label: 'Question',
          id,
          properties: {
            agent: data.agent || '',
            questions: questionsJson,
            structured_answer: '',
            draft_answer: '',
            sprint_id: sprintId,
            created_at: createdAt,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'Question', id },
        });

        return res(201, {
          id,
          agent: data.agent || '',
          questions: data.questions,
          sprintId,
          createdAt,
        });
      }

      case 'PUT': {
        const data = JSON.parse(body);

        // Submit structured answer
        if (data.structuredAnswer !== undefined) {
          const answerJson = JSON.stringify(data.structuredAnswer);
          const responder = getResponder(event);
          const answeredAt = new Date().toISOString();
          await updateNode({
            label: 'Question',
            id: questionId,
            properties: {
              structured_answer: answerJson,
              answered_by: responder.sub,
              answered_by_name: responder.displayName,
              answered_at: answeredAt,
            },
          });

          // Sync answer to DynamoDB so the agent's ask_question poll sees it
          if (process.env.AGENT_QUESTIONS_TABLE) {
            await ddb
              .send(
                new UpdateCommand({
                  TableName: process.env.AGENT_QUESTIONS_TABLE,
                  Key: { questionId },
                  UpdateExpression:
                    'SET #s = :s, structuredAnswer = :a, answeredAt = :t, answeredBy = :u, answeredByName = :n',
                  ExpressionAttributeNames: { '#s': 'status' },
                  ExpressionAttributeValues: {
                    ':s': 'answered',
                    ':a': answerJson,
                    ':t': Date.now(),
                    ':u': responder.sub,
                    ':n': responder.displayName,
                  },
                }),
              )
              .catch((e) => console.error('DynamoDB sync failed:', e.message));
          }

          // Server-origin reload hint: peers re-fetch the answered
          // question. Replaces the client broadcast.
          await broadcastToSprintChannel(sprintId, {
            action: 'question.answered',
            sprintId,
            questionId,
          });
        }

        // Save draft answer — persists collaborative draft WITHOUT triggering
        // the agent's question-answered flow (status stays 'pending').
        if (data.draftAnswer !== undefined && data.structuredAnswer === undefined) {
          const draftJson = JSON.stringify(data.draftAnswer);
          await updateNode({
            label: 'Question',
            id: questionId,
            properties: { draft_answer: draftJson },
          });

          // Sync draft to DynamoDB (does NOT change status)
          if (process.env.AGENT_QUESTIONS_TABLE) {
            await ddb
              .send(
                new UpdateCommand({
                  TableName: process.env.AGENT_QUESTIONS_TABLE,
                  Key: { questionId },
                  UpdateExpression: 'SET draftAnswer = :d',
                  ExpressionAttributeValues: { ':d': draftJson },
                }),
              )
              .catch((e) => console.error('DynamoDB draft sync failed:', e.message));
          }
        }

        // Add INFLUENCES edges when answer is recorded. The Question lives in the
        // sprint partition, so its edges are sprint-scoped.
        const hasInfluences =
          data.influencesRequirementIds || data.influencesUserStoryIds || data.influencesTaskIds;
        const sprintScope = hasInfluences
          ? { sprintId: (await getNode({ label: 'Question', id: questionId }))?.sprint_id }
          : null;
        if (data.influencesRequirementIds) {
          for (const rId of data.influencesRequirementIds) {
            await addEdge({
              scope: sprintScope,
              edgeLabel: 'INFLUENCES',
              from: { label: 'Question', id: questionId },
              to: { label: 'Requirement', id: rId },
            });
          }
        }
        if (data.influencesUserStoryIds) {
          for (const usId of data.influencesUserStoryIds) {
            await addEdge({
              scope: sprintScope,
              edgeLabel: 'INFLUENCES',
              from: { label: 'Question', id: questionId },
              to: { label: 'UserStory', id: usId },
            });
          }
        }
        if (data.influencesTaskIds) {
          for (const tId of data.influencesTaskIds) {
            await addEdge({
              scope: sprintScope,
              edgeLabel: 'INFLUENCES',
              from: { label: 'Question', id: questionId },
              to: { label: 'Task', id: tId },
            });
          }
        }

        const updated = await getNode({ label: 'Question', id: questionId });
        return res(200, mapQuestion(updated));
      }

      default:
        return res(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return res(500, { error: 'Internal server error' });
  }
};
