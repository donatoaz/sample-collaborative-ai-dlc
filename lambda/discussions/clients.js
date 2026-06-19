// lambda/discussions — shared clients and connection seams.
//
// Graph access goes through the shared graph-ddb client (DynamoDB adjacency
// list); the AWS SDK clients are constructed once and shared across every
// module so the whole lambda reuses warm connections.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { LambdaClient } from '@aws-sdk/client-lambda';

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const ssm = new SSMClient();
export const lambdaClient = new LambdaClient({});

export const locksTable = () => process.env.LOCKS_TABLE;
export const readStateTable = () => process.env.READ_STATE_TABLE;
