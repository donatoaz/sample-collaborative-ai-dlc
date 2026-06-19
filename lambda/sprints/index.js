import { randomUUID } from 'node:crypto';
import { buildResponse } from '../shared/response.js';
import {
  getNode,
  listNodes,
  addNode,
  updateNode,
  deleteNode,
  addEdge,
  dropEdge,
  getNeighbors,
  getSprintGraph,
} from '../shared/graph-ddb.js';
import { broadcastToSprintChannel } from '../shared/ws-fanout.js';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

const VALID_PHASES = ['INCEPTION', 'CONSTRUCTION', 'REVIEW', 'COMPLETED'];

const nonEmpty = (s) => (s && s !== '' ? s : null);

// Map the polymorphic tracker_* properties on a Sprint node into the
// normalized `tracker` DTO. Returns null when the sprint has no linked
// tracker resource (legacy sprints without a backfill, or sprints created
// without an issue link).
const mapTracker = (n) => {
  const provider = nonEmpty(n.tracker_provider);
  if (!provider) return null;
  return {
    provider,
    instance: nonEmpty(n.tracker_instance),
    externalProjectKey: nonEmpty(n.tracker_external_project_key),
    resourceType: nonEmpty(n.tracker_resource_type),
    resourceId: nonEmpty(n.tracker_resource_id),
    resourceUrl: nonEmpty(n.tracker_resource_url),
  };
};

const mapSprint = (n) => {
  const arn = n.current_execution_arn;
  const execId = n.current_execution_id;
  const status = n.current_agent_status;
  const prUrl = n.pr_url;
  const prNumber = n.pr_number;
  const branch = n.branch;
  const baseBranch = n.base_branch;

  const tracker = mapTracker(n);

  // Surface issueNumber/issueUrl for backward compatibility with the original
  // GitHub-issue integration (#171). New writes always populate the polymorphic
  // tracker_* fields, so prefer those. Pre-migration sprints fall back to the
  // legacy issue_number/issue_url properties — these are kept on disk
  // permanently so unmigrated data keeps rendering.
  let issueNumber;
  let issueUrl;
  if (tracker?.provider === 'github-issues' && tracker.resourceType === 'issue') {
    issueNumber = tracker.resourceId;
    issueUrl = tracker.resourceUrl;
  } else {
    issueNumber = nonEmpty(n.issue_number);
    issueUrl = nonEmpty(n.issue_url);
  }

  return {
    id: n.id || '',
    name: n.name || '',
    description: n.description || '',
    phase: n.phase || 'INCEPTION',
    createdAt: n.created_at || '',
    currentExecutionArn: arn && arn !== '' ? arn : null,
    currentExecutionId: execId && execId !== '' ? execId : null,
    currentAgentType: n.current_agent_type || null,
    currentAgentStatus: status && status !== '' ? status : null,
    agentStartedAt: n.agent_started_at || null,
    agentCompletedAt: n.agent_completed_at || null,
    prUrl: prUrl && prUrl !== '' ? prUrl : null,
    prNumber: prNumber && prNumber !== '' ? prNumber : null,
    branch: branch && branch !== '' ? branch : null,
    baseBranch: baseBranch && baseBranch !== '' ? baseBranch : null,
    issueNumber,
    issueUrl,
    tracker,
  };
};

export const handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { projectId, sprintId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        if (sprintId) {
          const sprint = await getNode({ label: 'Sprint', id: sprintId });
          if (!sprint) return res(404, { error: 'Sprint not found' });
          return res(200, mapSprint(sprint));
        }
        const list = await listNodes({ projectId, label: 'Sprint' });
        return res(200, list.map(mapSprint));
      }

      case 'POST': {
        const data = JSON.parse(body);
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const phase = data.phase || 'INCEPTION';
        if (!VALID_PHASES.includes(phase)) return res(400, { error: 'Invalid phase' });

        const issueNumber =
          data.issueNumber !== undefined && data.issueNumber !== null
            ? String(data.issueNumber)
            : '';
        const issueUrl = data.issueUrl || '';

        // Two ways the caller can pin a tracker resource to the sprint:
        //   1. data.tracker = {provider, instance, externalProjectKey, resourceType, resourceId, resourceUrl}
        //   2. data.issueNumber/issueUrl — interpreted as a github-issues tracker
        //      against the parent project's git_repo. Legacy path from #171,
        //      kept so older deployed frontends or external API callers keep
        //      working. The Phase 2 frontend (#196) writes (1).
        let trackerProperties = null;
        if (data.tracker?.provider) {
          trackerProperties = {
            provider: data.tracker.provider,
            instance: data.tracker.instance || '',
            externalProjectKey: data.tracker.externalProjectKey || '',
            resourceType: data.tracker.resourceType || 'issue',
            resourceId:
              data.tracker.resourceId !== undefined && data.tracker.resourceId !== null
                ? String(data.tracker.resourceId)
                : '',
            resourceUrl: data.tracker.resourceUrl || '',
          };
        } else if (issueNumber || issueUrl) {
          // Look up the parent project's git_repo so we can populate
          // externalProjectKey for the synthetic GitHub-issues tracker.
          const project = await getNode({ label: 'Project', id: projectId });
          const externalProjectKey = project?.git_repo || '';
          trackerProperties = {
            provider: 'github-issues',
            instance: 'public',
            externalProjectKey,
            resourceType: 'issue',
            resourceId: issueNumber,
            resourceUrl: issueUrl,
          };
        }

        const properties = {
          name: data.name,
          description: data.description || '',
          phase,
          sprint_id: id,
          created_at: createdAt,
          current_execution_arn: '',
          current_execution_id: '',
          current_agent_status: '',
          issue_number: issueNumber,
          issue_url: issueUrl,
        };
        if (trackerProperties) {
          properties.tracker_provider = trackerProperties.provider;
          properties.tracker_instance = trackerProperties.instance;
          properties.tracker_external_project_key = trackerProperties.externalProjectKey;
          properties.tracker_resource_type = trackerProperties.resourceType;
          properties.tracker_resource_id = trackerProperties.resourceId;
          properties.tracker_resource_url = trackerProperties.resourceUrl;
        }

        // Sprint is a project-scoped node; HAS_SPRINT is a project-scoped edge.
        await addNode({ scope: { projectId }, label: 'Sprint', id, properties });
        await addEdge({
          scope: { projectId },
          edgeLabel: 'HAS_SPRINT',
          from: { label: 'Project', id: projectId },
          to: { label: 'Sprint', id },
        });

        return res(201, {
          id,
          name: data.name,
          description: data.description || '',
          phase,
          createdAt,
          currentExecutionArn: null,
          currentExecutionId: null,
          currentAgentStatus: null,
          issueNumber: issueNumber || null,
          issueUrl: issueUrl || null,
          tracker: trackerProperties
            ? {
                provider: trackerProperties.provider,
                instance: trackerProperties.instance || null,
                externalProjectKey: trackerProperties.externalProjectKey || null,
                resourceType: trackerProperties.resourceType,
                resourceId: trackerProperties.resourceId || null,
                resourceUrl: trackerProperties.resourceUrl || null,
              }
            : null,
        });
      }

      case 'PUT': {
        const raw = JSON.parse(body);
        console.log('PUT request - sprintId:', sprintId);

        const existing = await getNode({ label: 'Sprint', id: sprintId });
        if (!existing) return res(404, { error: 'Sprint not found' });

        // Agent state fields are system-write-only; strip them from user requests.
        // The orchestrator and pool-worker update these via internal invocations.
        const USER_WRITABLE = ['name', 'description', 'phase'];
        const isSystemCaller = event.requestContext?.authorizer?.claims?.sub === 'system';
        const SYSTEM_FIELDS = [
          'currentExecutionArn',
          'currentExecutionId',
          'currentAgentType',
          'currentAgentStatus',
          'agentStartedAt',
          'agentCompletedAt',
          'prUrl',
          'prNumber',
          'branch',
          'baseBranch',
        ];
        const allowedKeys = isSystemCaller ? [...USER_WRITABLE, ...SYSTEM_FIELDS] : USER_WRITABLE;
        const data = Object.fromEntries(
          Object.entries(raw).filter(([k]) => allowedKeys.includes(k)),
        );

        if (data.phase) {
          if (!VALID_PHASES.includes(data.phase)) return res(400, { error: 'Invalid phase' });
        }

        const props = {};
        if (data.name) props.name = data.name;
        if (data.description !== undefined) props.description = data.description;
        if (data.phase) props.phase = data.phase;

        // Agent state fields (system-caller only)
        if (data.currentExecutionArn !== undefined)
          props.current_execution_arn = data.currentExecutionArn;
        if (data.currentExecutionId !== undefined)
          props.current_execution_id = data.currentExecutionId;
        if (data.currentAgentType !== undefined) props.current_agent_type = data.currentAgentType;
        if (data.currentAgentStatus !== undefined)
          props.current_agent_status = data.currentAgentStatus;
        if (data.agentStartedAt !== undefined) props.agent_started_at = data.agentStartedAt;
        if (data.agentCompletedAt !== undefined) props.agent_completed_at = data.agentCompletedAt;
        if (data.prUrl !== undefined) props.pr_url = data.prUrl || '';
        if (data.prNumber !== undefined)
          props.pr_number = data.prNumber ? String(data.prNumber) : '';
        if (data.branch !== undefined) props.branch = data.branch || '';
        if (data.baseBranch !== undefined) props.base_branch = data.baseBranch || '';

        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'Sprint', id: sprintId, properties: props });
        }

        const updated = await getNode({ label: 'Sprint', id: sprintId });

        // Server-origin reload hint: peers re-fetch the sprint and navigate
        // from the FETCHED phase — the payload deliberately carries no
        // phase. Replaces the client broadcast.
        if (data.phase) {
          await broadcastToSprintChannel(sprintId, {
            action: 'sprint.phaseChanged',
            sprintId,
          });
        }

        return res(200, mapSprint(updated));
      }

      case 'DELETE': {
        // Drop sprint and all contained nodes. The sprint partition
        // (SPRINT#<sprintId>) holds every node CONTAINS/HAS_REVIEW/etc. anchored
        // to the sprint — including discussion threads and their messages
        // (Discussion / DiscussionMessage) — so deleting that partition's nodes
        // reproduces the Gremlin union(out('CONTAINS'), out('HAS_REVIEW'),
        // out('HAS_DISCUSSION')..., identity()).drop() cascade delete.
        const { nodes } = await getSprintGraph({ sprintId });
        for (const node of nodes) {
          if (node.label === 'Sprint' && node.id === sprintId) continue;
          await deleteNode({ label: node.label, id: node.id });
        }

        // Drop the project-scoped HAS_SPRINT edge then the Sprint node itself.
        const { nodes: projects } = await getNeighbors({
          label: 'Sprint',
          id: sprintId,
          direction: 'in',
          edgeLabel: 'HAS_SPRINT',
        });
        const parentProjectId = projects.find((p) => p.label === 'Project')?.id;
        if (parentProjectId) {
          await dropEdge({
            scope: { projectId: parentProjectId },
            edgeLabel: 'HAS_SPRINT',
            from: { label: 'Project', id: parentProjectId },
            to: { label: 'Sprint', id: sprintId },
          });
        }
        await deleteNode({ label: 'Sprint', id: sprintId });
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
