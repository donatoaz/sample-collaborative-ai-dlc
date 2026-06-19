import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { buildResponse } from '../shared/response.js';
import {
  getNode,
  getNeighbors,
  addNode,
  updateNode,
  addEdge,
  deleteNodeWithEdges,
} from '../shared/graph-ddb.js';

const s3 = new S3Client({});

// Map a graph node into the Artifact DTO. Node properties are stored as plain
// attributes by graph-ddb, so this is a straight property read (no valueMap
// array-unwrapping like the Gremlin path).
const mapArtifact = (n) => ({
  id: n.id,
  type: n.type,
  contentS3Key: n.content_s3_key,
  stale: n.stale,
  createdAt: n.created_at,
  updatedAt: n.updated_at,
});

export const handler = async (event) => {
  const response = buildResponse(event);
  console.log(
    'Request:',
    JSON.stringify({
      httpMethod: event.httpMethod,
      path: event.path,
      pathParameters: event.pathParameters,
    }),
  );

  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  try {
    const { httpMethod, pathParameters, body } = event;
    const { projectId, artifactId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET':
        if (artifactId) {
          const artifact = await getNode({ label: 'Artifact', id: artifactId });
          if (!artifact) return response(404, { error: 'Artifact not found' });
          return response(200, mapArtifact(artifact));
        }
        const { nodes: artifacts } = await getNeighbors({
          label: 'Project',
          id: projectId,
          direction: 'out',
          edgeLabel: 'HAS_ARTIFACT',
        });
        return response(200, artifacts.map(mapArtifact));

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const s3Key = `${projectId}/${id}`;

        if (data.content) {
          await s3.send(
            new PutObjectCommand({
              Bucket: process.env.ARTIFACTS_BUCKET,
              Key: s3Key,
              Body: data.content,
            }),
          );
        }

        const now = new Date().toISOString();
        await addNode({
          scope: { projectId },
          label: 'Artifact',
          id,
          properties: {
            type: data.type,
            content_s3_key: s3Key,
            stale: false,
            created_at: now,
            updated_at: now,
          },
        });

        await addEdge({
          scope: { projectId },
          edgeLabel: 'HAS_ARTIFACT',
          from: { label: 'Project', id: projectId },
          to: { label: 'Artifact', id },
        });

        return response(201, {
          id,
          type: data.type,
          contentS3Key: s3Key,
          stale: false,
          createdAt: now,
          updatedAt: now,
        });
      }

      case 'PUT': {
        const data = JSON.parse(body);
        const artifact = await getNode({ label: 'Artifact', id: artifactId });
        if (!artifact) return response(404, { error: 'Artifact not found' });

        if (data.content) {
          await s3.send(
            new PutObjectCommand({
              Bucket: process.env.ARTIFACTS_BUCKET,
              Key: artifact.content_s3_key,
              Body: data.content,
            }),
          );
        }

        await updateNode({
          label: 'Artifact',
          id: artifactId,
          properties: { updated_at: new Date().toISOString() },
        });

        return response(200, { id: artifactId });
      }

      case 'DELETE': {
        const artifact = await getNode({ label: 'Artifact', id: artifactId });
        if (artifact?.content_s3_key) {
          await s3.send(
            new DeleteObjectCommand({
              Bucket: process.env.ARTIFACTS_BUCKET,
              Key: artifact.content_s3_key,
            }),
          );
        }
        await deleteNodeWithEdges({ label: 'Artifact', id: artifactId });
        return response(204, null);
      }

      default:
        return response(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return response(500, { error: 'Internal server error' });
  }
};
