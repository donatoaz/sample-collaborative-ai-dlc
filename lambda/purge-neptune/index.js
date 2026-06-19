import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';

// Admin tool — wipes the whole graph. Previously `g.V().drop()` against Neptune;
// now it empties the DynamoDB graph table (env GRAPH_TABLE) via a paginated
// Scan that projects only the primary key, then BatchWrite deletes in chunks of
// 25 (the BatchWriteItem limit). Filename kept as-is to avoid churn; it no
// longer touches Neptune. Multi-tenant partitioning is deferred (open-decisions
// D7), so this purges every partition in the table.

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const BATCH_SIZE = 25;

export const handler = async () => {
  const tableName = process.env.GRAPH_TABLE;
  if (!tableName) {
    return { statusCode: 500, error: 'GRAPH_TABLE env var not configured' };
  }

  let dropped = 0;
  let ExclusiveStartKey;

  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: tableName,
        // Only the key attributes are needed to issue deletes.
        ProjectionExpression: 'scopeId, sortKey',
        ExclusiveStartKey,
      }),
    );
    const items = page.Items || [];

    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const chunk = items.slice(i, i + BATCH_SIZE);
      await ddb.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName]: chunk.map((item) => ({
              DeleteRequest: { Key: { scopeId: item.scopeId, sortKey: item.sortKey } },
            })),
          },
        }),
      );
      dropped += chunk.length;
    }

    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  return { statusCode: 200, dropped };
};
