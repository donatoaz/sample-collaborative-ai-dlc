import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildResponse } from '../shared/response.js';
import { validateMcpServersJson } from '../shared/mcp-validator.js';
import {
  getNode,
  listNodes,
  addNode,
  updateNode,
  deleteNode,
  addEdge,
  dropEdge,
  getNeighbors,
  hasMember,
} from '../shared/graph-ddb.js';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

// Map a graph node into the Task DTO. Node properties are stored as plain
// attributes by graph-ddb, so this is a straight property read (no valueMap
// array-unwrapping like the Gremlin path).
const mapTask = (n) => ({
  id: n.id || '',
  title: n.title || '',
  description: n.description || '',
  status: n.status || 'todo',
  sprintId: n.sprint_id || '',
  dependencies: n.dependencies ? JSON.parse(n.dependencies) : [],
});

// ---------------------------------------------------------------------------
// Authorization helpers
// ---------------------------------------------------------------------------

// Verify taskId belongs to sprintId AND caller is a project member.
// Returns null on success, or a response on failure.
async function authorizeTaskAccess(res, event, sprintId, taskId) {
  const userId = event.requestContext?.authorizer?.claims?.sub;
  if (!userId) return res(401, { error: 'Unauthorized' });

  // Validate taskId belongs to sprintId (the Task carries its sprint_id, and the
  // CONTAINS edge anchors it to the sprint partition).
  const task = await getNode({ label: 'Task', id: taskId });
  if (!task || task.sprint_id !== sprintId) {
    return res(403, { error: 'Task does not belong to this sprint' });
  }

  // Derive projectId from sprint: the Project --HAS_SPRINT--> Sprint edge lets us
  // walk back to the owning Project node.
  const { nodes: projects } = await getNeighbors({
    label: 'Sprint',
    id: sprintId,
    direction: 'in',
    edgeLabel: 'HAS_SPRINT',
  });
  const projectId = projects.find((p) => p.label === 'Project')?.id;
  if (!projectId) return res(404, { error: 'Project not found for sprint' });

  const isMember = await hasMember({ projectId, userId });
  if (!isMember) return res(403, { error: 'Access denied' });

  return null;
}

// Verify task status is 'todo'. Returns null on success, or a response on failure.
async function requireTodoStatus(res, taskId) {
  const task = await getNode({ label: 'Task', id: taskId });
  if (!task) return res(404, { error: 'Task not found' });
  if (task.status !== 'todo') {
    return res(409, { error: 'Task settings can only be modified when status is todo' });
  }
  return null;
}

export const handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId, taskId } = pathParameters || {};

    // ---------------------------------------------------------------------------
    // Sub-resource routing: /sprints/{sprintId}/tasks/{taskId}/mcp-servers
    //                       /sprints/{sprintId}/tasks/{taskId}/steering-docs
    // Detected by examining event.path since each sub-resource has its own
    // API Gateway resource that maps to this Lambda.
    // ---------------------------------------------------------------------------
    const requestPath = event.path || '';
    if (taskId && requestPath.endsWith('/mcp-servers')) {
      return await handleTaskMcpServers(res, event, httpMethod, sprintId, taskId, body);
    }
    if (taskId && requestPath.endsWith('/steering-docs')) {
      return await handleTaskSteeringDocs(res, event, httpMethod, sprintId, taskId, body);
    }

    switch (httpMethod) {
      case 'GET': {
        if (taskId) {
          const task = await getNode({ label: 'Task', id: taskId });
          if (!task) return res(404, { error: 'Task not found' });
          return res(200, mapTask(task));
        }
        const list = await listNodes({ sprintId, label: 'Task' });
        return res(200, list.map(mapTask));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const dependencies = data.dependencies || [];

        await addNode({
          scope: { sprintId },
          label: 'Task',
          id,
          properties: {
            title: data.title,
            description: data.description || '',
            status: data.status || 'todo',
            sprint_id: sprintId,
            dependencies: JSON.stringify(dependencies),
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'Task', id },
        });

        // BREAKS_INTO from Requirement and/or UserStory
        if (data.requirementId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'BREAKS_INTO',
            from: { label: 'Requirement', id: data.requirementId },
            to: { label: 'Task', id },
          });
        }
        if (data.userStoryId) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'BREAKS_INTO',
            from: { label: 'UserStory', id: data.userStoryId },
            to: { label: 'Task', id },
          });
        }

        // DEPENDS_ON edges for task dependencies
        for (const depId of dependencies) {
          await addEdge({
            scope: { sprintId },
            edgeLabel: 'DEPENDS_ON',
            from: { label: 'Task', id },
            to: { label: 'Task', id: depId },
          });
        }

        return res(201, {
          id,
          title: data.title,
          description: data.description || '',
          status: data.status || 'todo',
          sprintId,
          dependencies,
        });
      }

      case 'PUT': {
        const authErr = await authorizeTaskAccess(res, event, sprintId, taskId);
        if (authErr) return authErr;

        const data = JSON.parse(body);

        // Status changes are always allowed (orchestrator agents need them).
        // Other field edits require status === 'todo'.
        const isStatusChangeOnly = Object.keys(data).length === 1 && data.status;
        if (!isStatusChangeOnly) {
          const statusErr = await requireTodoStatus(res, taskId);
          if (statusErr) return statusErr;
        }

        const props = {};
        if (data.title) props.title = data.title;
        if (data.description !== undefined) props.description = data.description;
        if (data.status) {
          props.status = data.status;

          // When resetting a task back to "todo", clear execution metadata so it can be re-dispatched cleanly.
          // This handles the case where a task was marked "done" or "failed" but the work was lost (e.g. push failed).
          if (data.status === 'todo') {
            props.task_execution_id = '';
            props.task_execution_arn = '';
            props.task_execution_status = 'reset';
          }
        }

        // Update dependencies if provided
        if (data.dependencies !== undefined) {
          props.dependencies = JSON.stringify(data.dependencies);
        }

        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'Task', id: taskId, properties: props });
        }

        if (data.dependencies !== undefined) {
          // Remove old DEPENDS_ON edges
          const { edges } = await getNeighbors({
            label: 'Task',
            id: taskId,
            direction: 'out',
            edgeLabel: 'DEPENDS_ON',
          });
          for (const e of edges) {
            await dropEdge({
              scope: { sprintId },
              edgeLabel: 'DEPENDS_ON',
              from: { label: 'Task', id: taskId },
              to: { label: 'Task', id: e.toId },
            });
          }

          // Add new DEPENDS_ON edges
          for (const depId of data.dependencies) {
            await addEdge({
              scope: { sprintId },
              edgeLabel: 'DEPENDS_ON',
              from: { label: 'Task', id: taskId },
              to: { label: 'Task', id: depId },
            });
          }
        }

        const updated = await getNode({ label: 'Task', id: taskId });
        return res(200, mapTask(updated));
      }

      case 'DELETE': {
        await deleteNode({ label: 'Task', id: taskId });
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

// ---------------------------------------------------------------------------
// Task-level config: GET/PUT /sprints/{sprintId}/tasks/{taskId}/mcp-servers
//                    GET/PUT /sprints/{sprintId}/tasks/{taskId}/steering-docs
// Manages task-level mcp_servers and steering_docs properties.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Task-level MCP servers: GET/PUT /sprints/{sprintId}/tasks/{taskId}/mcp-servers
// ---------------------------------------------------------------------------

async function handleTaskMcpServers(res, event, httpMethod, sprintId, taskId, body) {
  if (httpMethod === 'GET') {
    const task = await getNode({ label: 'Task', id: taskId });
    if (!task) return res(404, { error: 'Task not found' });
    const raw = task.mcp_servers || '[]';
    return res(200, { mcpServers: raw });
  }

  if (httpMethod === 'PUT') {
    const authErr = await authorizeTaskAccess(res, event, sprintId, taskId);
    if (authErr) return authErr;
    const statusErr = await requireTodoStatus(res, taskId);
    if (statusErr) return statusErr;

    const data = JSON.parse(body || '{}');
    const mcpServersJson = data.mcpServers || '[]';
    const validation = validateMcpServersJson(mcpServersJson);
    if (!validation.valid) {
      return res(400, {
        error: 'Invalid MCP servers configuration',
        issues: validation.issues,
      });
    }
    await updateNode({ label: 'Task', id: taskId, properties: { mcp_servers: mcpServersJson } });
    return res(200, { saved: true });
  }

  return res(405, { error: 'Method not allowed' });
}

// ---------------------------------------------------------------------------
// Task-level steering docs: GET/PUT /sprints/{sprintId}/tasks/{taskId}/steering-docs
// ---------------------------------------------------------------------------

async function handleTaskSteeringDocs(res, event, httpMethod, sprintId, taskId, body) {
  const artifactsBucket = process.env.ARTIFACTS_BUCKET;
  const region = process.env.AWS_REGION || 'us-east-1';
  const s3 = new S3Client({ region });

  if (httpMethod === 'GET') {
    const task = await getNode({ label: 'Task', id: taskId });
    if (!task) return res(404, { error: 'Task not found' });
    let docs = [];
    try {
      docs = JSON.parse(task.steering_docs || '[]');
    } catch {
      docs = [];
    }

    // Generate presigned download URLs using the s3Keys already stored in metadata
    const docsWithUrls = await Promise.all(
      docs.map(async (doc) => {
        if (!doc.s3Key || !artifactsBucket) return doc;
        try {
          const downloadUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
            { expiresIn: 3600 },
          );
          return { ...doc, downloadUrl };
        } catch {
          return doc;
        }
      }),
    );

    return res(200, { steeringDocs: docsWithUrls });
  }

  if (httpMethod === 'PUT') {
    const authErr = await authorizeTaskAccess(res, event, sprintId, taskId);
    if (authErr) return authErr;
    const statusErr = await requireTodoStatus(res, taskId);
    if (statusErr) return statusErr;

    const data = JSON.parse(body || '{}');

    if (!artifactsBucket) {
      return res(500, { error: 'ARTIFACTS_BUCKET env var not configured' });
    }

    const incomingDocs = data.steeringDocs || [];
    if (incomingDocs.length > 20) {
      return res(400, { error: 'Maximum 20 steering documents per task' });
    }

    // Resolve project ID for S3 key construction.
    // Edge model: Project --HAS_SPRINT--> Sprint --CONTAINS--> Task
    let projectId = '';
    try {
      const { nodes: projects } = await getNeighbors({
        label: 'Sprint',
        id: sprintId,
        direction: 'in',
        edgeLabel: 'HAS_SPRINT',
      });
      projectId = projects.find((p) => p.label === 'Project')?.id || '';
    } catch (err) {
      console.error('[tasks] Failed to resolve projectId for task', taskId, err.message);
    }
    if (!projectId) {
      return res(404, { error: 'Could not resolve project for task; cannot save steering docs' });
    }

    // Compute S3 keys and generate presigned upload URLs
    const uploadUrls = [];
    const savedDocs = [];
    for (const doc of incomingDocs) {
      const filename = doc.filename || '';
      const safeBase = path.basename(filename);
      if (!safeBase || safeBase !== filename || !safeBase.toLowerCase().endsWith('.md')) {
        return res(400, {
          error: `Invalid filename "${filename}". Must end in .md and contain no path separators.`,
        });
      }
      const s3Key = `steering/${projectId}/${taskId}/task--${safeBase}`;
      try {
        const uploadUrl = await getSignedUrl(
          s3,
          new PutObjectCommand({
            Bucket: artifactsBucket,
            Key: s3Key,
            ContentType: 'text/markdown',
          }),
          { expiresIn: 3600 },
        );
        uploadUrls.push({ filename: safeBase, s3Key, uploadUrl });
      } catch (err) {
        console.error(`[tasks] Failed to generate presigned URL for ${s3Key}:`, err.message);
      }
      savedDocs.push({ filename: safeBase, s3Key });
    }

    // Persist steering_docs metadata to the graph
    const metadataJson = JSON.stringify(savedDocs);
    await updateNode({ label: 'Task', id: taskId, properties: { steering_docs: metadataJson } });

    return res(200, { saved: true, uploadUrls });
  }

  return res(405, { error: 'Method not allowed' });
}
