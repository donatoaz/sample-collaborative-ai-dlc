const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { DynamoDBClient, QueryCommand: DDBRawQueryCommand } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} = require('@aws-sdk/client-apigatewaymanagementapi');
const fs = require('fs');
const { createPrsForRepos, missingRepos } = require('./create-repo-prs');
// Shared DynamoDB adjacency-list graph client. Vendored into the image next to
// this file at build time (the Dockerfile copies lambda/shared/graph-ddb.js into
// /opt/mcp-server-graph); reads its table name from process.env.GRAPH_TABLE.
const graph = require('./graph-ddb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});

const LOG_FILE = '/tmp/mcp-graph.log';
const POLL_INTERVAL_MS = 3000;

const env = {
  projectId: process.env.PROJECT_ID,
  sprintId: process.env.SPRINT_ID,
  questionsTable: process.env.QUESTIONS_TABLE,
  connectionsTable: process.env.CONNECTIONS_TABLE,
  websocketEndpoint: process.env.WEBSOCKET_ENDPOINT,
  submitQuestionLambda: process.env.SUBMIT_QUESTION_LAMBDA,
  gitToken: process.env.GIT_TOKEN || '',
  gitRepo: process.env.GIT_REPO || '',
  gitRepos: (() => {
    try {
      return JSON.parse(process.env.GIT_REPOS || '[]');
    } catch {
      return [];
    }
  })(),
};

// Parse a GitHub repository identifier in "owner/repo" form into its parts.
// Multiple call sites .split('/') and destructure [owner, repo] before building
// api.github.com URLs; a malformed value (empty, no slash, extra segments) would
// otherwise produce an undefined owner/repo and a silently-wrong request. Throw a
// clear error instead so the failure is attributable.
function parseOwnerRepo(s) {
  if (typeof s !== 'string') {
    throw new Error(`Invalid repository identifier: expected "owner/repo", got ${typeof s}`);
  }
  const parts = s.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository identifier "${s}": expected "owner/repo"`);
  }
  return { owner: parts[0], repo: parts[1] };
}

// --- Graph helpers ---
// All graph access now goes through the shared DynamoDB adjacency-list client
// (`graph`). It returns clean node objects ({ id, label, ...props }) and edge
// objects ({ source, target, label, ... }) directly, so the old Gremlin
// connection machinery and the valueMap->object `propsToObj` shim are gone.

// Scope for a sprint-contained artifact. Almost every node/edge the MCP server
// writes lives inside the current sprint's partition.
const sprintScope = (sprintId = env.sprintId) => ({ sprintId });
// Scope for project-level edges (HAS_SPRINT, CARRIED_FROM) — see the migration
// design doc's scope table.
const projectScope = (projectId = env.projectId) => ({ projectId });

// Cross-cutting edges live in the PROJECT# partition; every other edge is
// internal to a sprint. (See the migration design doc's scope table.) Used to
// scope agent-supplied edges in add_node / add_edge.
const PROJECT_SCOPED_EDGES = new Set(['HAS_SPRINT', 'HAS_MEMBER', 'HAS_REPO', 'CARRIED_FROM']);
const edgeScope = (edgeLabel) =>
  PROJECT_SCOPED_EDGES.has(edgeLabel) ? projectScope() : sprintScope();

// Labels that hang off a Sprint via CONTAINS (used for artifact counts). Review,
// PullRequest and PRGroup are linked via HAS_REVIEW/HAS_PR/HAS_PR_GROUP, not
// CONTAINS, so they are intentionally excluded — matching the old
// Sprint.out('CONTAINS').groupCount() which only saw CONTAINS children.
const CONTAINS_CHILD_LABELS = [
  'Requirement',
  'UserStory',
  'Task',
  'CodeFile',
  'Question',
  'GeneralInfo',
];

// Sprints in this project other than the current one, newest first — the shared
// shape behind the old Project.out('HAS_SPRINT').has(id neq current).order(created_at desc).
async function previousSprints() {
  const { nodes } = await graph.getNeighbors({
    label: 'Project',
    id: env.projectId,
    direction: 'out',
    edgeLabel: 'HAS_SPRINT',
  });
  return nodes
    .filter((n) => n.label === 'Sprint' && n.id !== env.sprintId)
    .toSorted((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

// Upsert a sprint-scoped node, mirroring the old Gremlin
// `.fold().coalesce(unfold(), addV(...creationOnly)).property(...mutable)`:
// existing nodes keep their `creationOnly` attrs (e.g. created_at) and only get
// `mutable` updated; new nodes are created with both. Returns the resulting node.
async function upsertNode({ scope = sprintScope(), label, id, creationOnly = {}, mutable = {} }) {
  const existing = await graph.getNode({ label, id });
  if (existing) {
    return Object.keys(mutable).length
      ? await graph.updateNode({ label, id, properties: mutable })
      : existing;
  }
  return graph.addNode({ scope, label, id, properties: { ...creationOnly, ...mutable } });
}

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}
function err(msg) {
  return { content: [{ type: 'text', text: msg }], isError: true };
}

const VALID_LABELS = [
  'Project',
  'Sprint',
  'Requirement',
  'UserStory',
  'Task',
  'CodeFile',
  'Review',
  'Question',
  'GeneralInfo',
  'PullRequest',
  'PRGroup',
  'AgentRun',
  'Discussion',
  'DiscussionMessage',
];
const VALID_EDGES = [
  'HAS_SPRINT',
  'CONTAINS',
  'HAS_REVIEW',
  'HAS_PR',
  'HAS_PR_GROUP',
  'GROUPS',
  'BREAKS_INTO',
  'IMPLEMENTED_BY',
  'REVIEWS',
  'VALIDATES',
  'INFLUENCES',
  'CARRIED_FROM',
  'DEPENDS_ON',
  'RELATES_TO',
  'HAS_AGENT_RUN',
  'HAS_DISCUSSION',
  'DISCUSSES',
  'HAS_MESSAGE',
];

// --- MCP Server ---

const server = new McpServer({ name: 'graph-mcp-server', version: '1.0.0' });

// ─── RESOURCE: data model ───

const DATA_MODEL = `# Graph Data Model

## Node Types
- Project: id, name, description, created_at
- Sprint: id, name, description, phase (INCEPTION|CONSTRUCTION|REVIEW|COMPLETED), created_at, branch, base_branch
- Requirement: id, title, description, acceptance_criteria, sprint_id
- UserStory: id, title, description, story_points, sprint_id
- Task: id, title, description, status, sprint_id
- CodeFile: id, file_path, repository (owner/repo), commit_ref, summary, sprint_id
- Review: id, status (PENDING|PASSED|FAILED|PARTIAL), comments, blind_review, blind_status (PENDING|PASSED|FAILED|PARTIAL), blind_risk_score, blind_risk_reasoning, full_review, full_status (PENDING|PASSED|FAILED|PARTIAL), full_risk_score, full_risk_reasoning, sprint_id, stale (true|false), stale_at
- Question: id, agent, questions (JSON array of structured questions), structured_answer (JSON), sprint_id, created_at
- GeneralInfo: id, type, title, content, sprint_id, created_at
- PullRequest: id, pr_url, pr_number, branch, base_branch, repository (owner/repo), sprint_id, created_at, stale (true|false), stale_at, pr_state (open|closed|merged)
- PRGroup: id, title, sprint_id, created_at — groups related PRs across multiple repos into a single logical unit
- AgentRun: id, phase (INCEPTION|CONSTRUCTION|REVIEW|DISCUSSION), agent_type, run_number, prompt, execution_id, status (running|completed|failed), started_at, completed_at, sprint_id — DISCUSSION runs are in-thread assists (discussion_id, command, requested_by, requested_by_name), not pipeline phases
- Discussion: id, title (nullable), entity_type (sprint|inception|question|requirement|userstory|task|review|generalinfo), entity_id, entity_title, sprint_id, status (open|resolved), resolved_by, resolved_by_name, resolved_at, resolution_summary, outcome_message_id, created_at, created_by, created_by_name, last_message_at — team discussion thread anchored to a sprint entity. Resolution summaries represent TEAM DECISIONS.
- DiscussionMessage: id, content (markdown), author_id, author_name, author_type (user|agent), command, requested_by, requested_by_name, mentions (JSON array of user subs), redacted, created_at, updated_at, discussion_id, sprint_id

## Edge Types
- Project --HAS_SPRINT--> Sprint (1..*)
- Sprint --CONTAINS--> Requirement|UserStory|Task|CodeFile|Question|GeneralInfo (0..*)
- Sprint --HAS_REVIEW--> Review (1..* — one per run; stale=true means superseded)
- Sprint --HAS_PR--> PullRequest (0..* — one active per repo per run; stale=true means superseded/merged)
- Sprint --HAS_PR_GROUP--> PRGroup (0..* — one per construction run in multi-repo projects)
- PRGroup --GROUPS--> PullRequest (1..* — links a group to its individual per-repo PRs)
- Sprint --HAS_AGENT_RUN--> AgentRun (0..*)
- Requirement --BREAKS_INTO--> UserStory (1..*), Task (0..*)
- UserStory --BREAKS_INTO--> Task (1..*)
- Task --IMPLEMENTED_BY--> CodeFile (1..*)
- UserStory --IMPLEMENTED_BY--> CodeFile (0..*, shortcut)
- Review --REVIEWS--> CodeFile (0..*)
- Review --VALIDATES--> Requirement|UserStory (0..*)
- Question --INFLUENCES--> Requirement|UserStory|Task (0..*)
- Task --DEPENDS_ON--> Task (0..*, task must complete before this one can start)
- Requirement --CARRIED_FROM--> Requirement (0..1, cross-sprint lineage)
- GeneralInfo --CARRIED_FROM--> GeneralInfo (0..1, cross-sprint knowledge carry-forward)
- GeneralInfo --RELATES_TO--> Requirement|UserStory|Task (0..*, general info can relate to any artifact)
- Sprint --HAS_DISCUSSION--> Discussion (0..*, structural scoping)
- Discussion --DISCUSSES--> Sprint|Question|Requirement|UserStory|Task|Review|GeneralInfo (1, the anchored entity)
- Discussion --HAS_MESSAGE--> DiscussionMessage (0..*)
`;

server.resource('data-model', 'graph://data-model', { mimeType: 'text/plain' }, async () => ({
  contents: [{ uri: 'graph://data-model', text: DATA_MODEL, mimeType: 'text/plain' }],
}));

// ─── READ ───

server.tool(
  'get_node',
  `Fetch a single node by its label and id property. Returns all properties of the node.
Use this when you know the exact node you need (e.g. a specific Requirement or Task).
Valid labels: ${VALID_LABELS.join(', ')}.`,
  {
    label: z.enum(VALID_LABELS).describe('The vertex label (e.g. "Requirement", "Task")'),
    id: z.string().describe('The id property value of the node'),
  },
  async ({ label, id }) => {
    try {
      const node = await graph.getNode({ label, id });
      if (!node) return err(`${label} with id "${id}" not found`);
      return ok(node);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'list_nodes',
  `List all nodes of a given label within the current sprint. Returns id, title/name, and status for each.
Use this to get an overview of all artifacts of a type (e.g. all Tasks in the sprint).
Valid labels: ${VALID_LABELS.join(', ')}.`,
  {
    label: z.enum(VALID_LABELS).describe('The vertex label to list'),
  },
  async ({ label }) => {
    try {
      if (label === 'Project') {
        // Project is a single project-scoped node; mirror the old one-element list.
        const node = await graph.getNode({ label: 'Project', id: env.projectId });
        return ok(node ? [node] : []);
      }
      if (label === 'Sprint') {
        // Sprints are project-scoped, reached from the Project via HAS_SPRINT.
        const { nodes } = await graph.getNeighbors({
          label: 'Project',
          id: env.projectId,
          direction: 'out',
          edgeLabel: 'HAS_SPRINT',
        });
        return ok(nodes);
      }
      // All remaining labels (Requirement/UserStory/Task/CodeFile/Review/
      // PullRequest/PRGroup/Question/GeneralInfo/AgentRun/Discussion/
      // DiscussionMessage) are sprint-scoped, so they live in this sprint's
      // partition under NODE#<label>#. Listing by label within the scope is
      // equivalent to the old
      // Sprint.out(CONTAINS|HAS_REVIEW|HAS_PR|HAS_PR_GROUP|HAS_DISCUSSION
      // [.out('HAS_MESSAGE')]).hasLabel(label).
      const nodes = await graph.listNodes({ sprintId: env.sprintId, label });
      return ok(nodes);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'post_discussion_message',
  `Post your final reply into a team discussion thread. ONLY available for discussion-assist runs — call it EXACTLY ONCE with your complete markdown answer as the last step of the assist.
The message is persisted to the graph and broadcast live to the team.`,
  {
    discussionId: z.string().describe('The discussion thread id (from your assist instructions)'),
    content: z.string().min(1).max(10_000).describe('The final reply, as markdown'),
  },
  async ({ discussionId, content }) => {
    try {
      const jobDiscussionId = process.env.DISCUSSION_ID || '';
      if (!jobDiscussionId) {
        return err('post_discussion_message is only available for discussion-assist runs');
      }
      if (discussionId !== jobDiscussionId) {
        return err(
          `This assist run may only post to discussion "${jobDiscussionId}" — got "${discussionId}"`,
        );
      }
      const agentCli = process.env.AGENT_CLI || 'agent';
      const now = new Date().toISOString();
      const message = {
        id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        content,
        authorId: `agent:${agentCli}`,
        authorName: `${agentCli} assistant`,
        authorType: 'agent',
        command: process.env.DISCUSSION_COMMAND || undefined,
        requestedBy: process.env.DISCUSSION_REQUESTED_BY || undefined,
        requestedByName: process.env.DISCUSSION_REQUESTED_BY_NAME || undefined,
        mentions: [],
        createdAt: now,
        updatedAt: now,
        discussionId,
        sprintId: env.sprintId || '',
      };

      // Confirm the discussion thread exists (it is sprint-scoped) before
      // writing the message + HAS_MESSAGE edge into the same sprint partition.
      const discussion = await graph.getNode({ label: 'Discussion', id: discussionId });
      if (!discussion) return err(`Discussion "${discussionId}" not found`);

      await graph.addNode({
        scope: { sprintId: env.sprintId },
        label: 'DiscussionMessage',
        id: message.id,
        properties: {
          content: message.content,
          author_id: message.authorId,
          author_name: message.authorName,
          author_type: 'agent',
          command: process.env.DISCUSSION_COMMAND || '',
          requested_by: process.env.DISCUSSION_REQUESTED_BY || '',
          requested_by_name: process.env.DISCUSSION_REQUESTED_BY_NAME || '',
          mentions: '[]',
          created_at: now,
          updated_at: now,
          discussion_id: discussionId,
          sprint_id: env.sprintId || '',
        },
      });
      await graph.addEdge({
        scope: { sprintId: env.sprintId },
        edgeLabel: 'HAS_MESSAGE',
        from: { label: 'Discussion', id: discussionId },
        to: { label: 'DiscussionMessage', id: message.id },
      });
      // Bump the thread's last_message_at (cardinality.single property update).
      await graph.updateNode({
        label: 'Discussion',
        id: discussionId,
        properties: { last_message_at: now },
      });

      // Marker for acp-client's fallback-post guard — proves the
      // reply landed through the tool.
      try {
        fs.writeFileSync(`/tmp/discussion-posted-${process.env.EXECUTION_ID || ''}`, message.id);
      } catch {
        /* best-effort */
      }

      // Full-payload broadcast to the sprint channel: clients that
      // missed every stream chunk still render the durable reply.
      await broadcastToSprintChannel({
        type: 'discussion.message',
        executionId: process.env.EXECUTION_ID || undefined,
        sprintId: env.sprintId || '',
        discussionId,
        message,
      });

      return ok({ posted: true, messageId: message.id });
    } catch (e) {
      return err(e.message);
    }
  },
);

// ─── TRAVERSE ───

server.tool(
  'get_discussions',
  `Get the team discussion threads of the current sprint, each with its chronological messages and (when resolved) the resolution summary. Discussions are chat threads the human team attaches to sprint entities (questions, requirements, user stories, tasks, reviews, the sprint itself, ...).
USE THIS for team context on entities you work on — resolution summaries represent TEAM DECISIONS and open threads show unresolved positions.
Optionally filter to the thread(s) anchored on one entity via entityId.`,
  {
    entityId: z
      .string()
      .optional()
      .describe('Optional: only threads anchored on this entity id (e.g. a Task or Question id)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe('Max messages returned per thread (most recent first trimmed to oldest-first)'),
  },
  async ({ entityId, limit }) => {
    try {
      // Discussions are sprint-scoped (HAS_DISCUSSION from the Sprint) — list
      // them in the sprint partition, optionally narrowing to one anchor entity.
      let threads = await graph.listNodes({ sprintId: env.sprintId, label: 'Discussion' });
      if (entityId) threads = threads.filter((d) => d.entity_id === entityId);

      const sortKey = (m) => `${m.created_at}|${m.id}`;
      const discussions = [];
      for (const d of threads) {
        // Each thread's messages hang off HAS_MESSAGE (Discussion -> Message).
        const { nodes: rawMessages } = await graph.getNeighbors({
          label: 'Discussion',
          id: d.id,
          direction: 'out',
          edgeLabel: 'HAS_MESSAGE',
        });
        const messages = rawMessages.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
        // Most recent `limit` messages, returned oldest-first. Redacted
        // messages already carry replacement content only — the original
        // is purged at redact time.
        const trimmed = messages.slice(-limit).map((m) => ({
          id: m.id,
          content: m.content,
          authorName: m.author_name,
          authorType: m.author_type,
          command: m.command || undefined,
          redacted: m.redacted === 'true' || m.redacted === true || undefined,
          createdAt: m.created_at,
        }));
        discussions.push({
          id: d.id,
          entityType: d.entity_type,
          entityId: d.entity_id,
          entityTitle: d.entity_title,
          status: d.status,
          resolutionSummary: d.resolution_summary || undefined,
          outcomeMessageId: d.outcome_message_id || undefined,
          createdByName: d.created_by_name,
          lastMessageAt: d.last_message_at,
          messageCount: messages.length,
          messages: trimmed,
        });
      }
      discussions.sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : -1));
      return ok(discussions);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'get_neighbors',
  `Get all nodes directly connected to a given node, optionally filtered by edge direction and label.
Use this to traverse the graph — e.g. find all Tasks that a Requirement BREAKS_INTO,
or all CodeFiles that IMPLEMENTED_BY a Task.
Valid edge labels: ${VALID_EDGES.join(', ')}.`,
  {
    label: z.enum(VALID_LABELS).describe('Label of the starting node'),
    id: z.string().describe('The id property of the starting node'),
    direction: z
      .enum(['out', 'in', 'both'])
      .default('out')
      .describe('Edge direction: out (default), in, or both'),
    edgeLabel: z
      .string()
      .optional()
      .describe('Optional: filter to a specific edge label (e.g. "BREAKS_INTO")'),
  },
  async ({ label, id, direction, edgeLabel }) => {
    try {
      // Old behaviour returned just the neighbour vertices (valueMap list), so
      // surface only the resolved neighbour nodes from the client.
      const { nodes } = await graph.getNeighbors({ label, id, direction, edgeLabel });
      return ok(nodes);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'get_sprint_graph',
  `Get the full subgraph for the current sprint: all contained nodes and the edges between them.
Returns { nodes: [...], edges: [...] }. Use this to understand the complete structure and
dependency chain of the sprint at a glance.`,
  {},
  async () => {
    try {
      return ok(buildSprintGraph(await graph.getSprintGraph({ sprintId: env.sprintId })));
    } catch (e) {
      return err(e.message);
    }
  },
);

// Project the client's whole-sprint subgraph onto the public { nodes, edges }
// shape these tools have always returned:
//  - drop the Sprint node itself (the old query started from the Sprint's
//    children, never including the Sprint vertex);
//  - drop the structural anchor edges (CONTAINS / HAS_REVIEW / HAS_PR /
//    HAS_PR_GROUP / HAS_DISCUSSION / HAS_MESSAGE), keeping only the semantic
//    edges between contained nodes (BREAKS_INTO, IMPLEMENTED_BY, DEPENDS_ON,
//    GROUPS, REVIEWS, VALIDATES, DISCUSSES, ...);
//  - Discussion threads are part of the sprint graph (linked to their anchors
//    by DISCUSSES); individual DiscussionMessage nodes are excluded — clutter.
//  - reduce each edge to { source, target, label }.
const STRUCTURAL_EDGES = [
  'CONTAINS',
  'HAS_REVIEW',
  'HAS_PR',
  'HAS_PR_GROUP',
  'HAS_DISCUSSION',
  'HAS_MESSAGE',
];
function buildSprintGraph({ nodes, edges }) {
  const contained = nodes.filter((n) => n.label !== 'Sprint' && n.label !== 'DiscussionMessage');
  const containedIds = new Set(contained.map((n) => n.id));
  const edgeList = edges
    .filter((e) => !STRUCTURAL_EDGES.includes(e.label))
    // Keep only edges whose both endpoints are contained nodes (the old query
    // bounded edges to the contained set via where(otherV within nodeIds)).
    .filter((e) => containedIds.has(e.source) && containedIds.has(e.target))
    .map((e) => ({ source: e.source, target: e.target, label: e.label }));
  return { nodes: contained, edges: edgeList };
}

// ─── LOOKUP ───

server.tool(
  'find_nodes',
  `Search for nodes by matching a property value (exact or substring).
Use this when you need to find nodes by title, status, file_path, or any other property.`,
  {
    label: z.enum(VALID_LABELS).describe('Label to search within'),
    property: z.string().describe('Property name to match (e.g. "title", "status", "file_path")'),
    value: z.string().describe('Value to search for (exact match)'),
  },
  async ({ label, property, value }) => {
    try {
      const nodes = await graph.findNodes({ label, property, value });
      return ok(nodes);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'get_dependency_chain',
  `Trace the full dependency chain from a Requirement down to CodeFiles.
Returns the tree: Requirement → UserStories → Tasks → CodeFiles.
Use this to understand the full implementation lineage of a requirement.`,
  {
    requirementId: z.string().describe('The id of the Requirement node'),
  },
  async ({ requirementId }) => {
    try {
      const req = await graph.getNode({ label: 'Requirement', id: requirementId });
      if (!req) return err(`Requirement "${requirementId}" not found`);

      // Requirement --BREAKS_INTO--> UserStory (filter the neighbour set by
      // label, mirroring the old .out('BREAKS_INTO').hasLabel('UserStory')).
      const { nodes: storyNodes } = await graph.getNeighbors({
        label: 'Requirement',
        id: requirementId,
        direction: 'out',
        edgeLabel: 'BREAKS_INTO',
      });
      const stories = storyNodes.filter((n) => n.label === 'UserStory');

      const chain = { requirement: req, stories: [] };
      for (const storyObj of stories) {
        // UserStory --BREAKS_INTO--> Task
        const { nodes: taskNodes } = await graph.getNeighbors({
          label: 'UserStory',
          id: storyObj.id,
          direction: 'out',
          edgeLabel: 'BREAKS_INTO',
        });
        const tasks = taskNodes.filter((n) => n.label === 'Task');
        const taskList = [];
        for (const taskObj of tasks) {
          // Task --IMPLEMENTED_BY--> CodeFile
          const { nodes: fileNodes } = await graph.getNeighbors({
            label: 'Task',
            id: taskObj.id,
            direction: 'out',
            edgeLabel: 'IMPLEMENTED_BY',
          });
          const codeFiles = fileNodes.filter((n) => n.label === 'CodeFile');
          taskList.push({ ...taskObj, codeFiles });
        }
        chain.stories.push({ ...storyObj, tasks: taskList });
      }
      return ok(chain);
    } catch (e) {
      return err(e.message);
    }
  },
);

// ─── UPDATE ───

server.tool(
  'update_node',
  `Update one or more properties on an existing node. Cannot change the node's label or id.
Use this to update status, description, title, or any mutable property.`,
  {
    label: z.enum(VALID_LABELS).describe('Label of the node to update'),
    id: z.string().describe('The id property of the node'),
    properties: z
      .record(z.string(), z.string())
      .describe(
        'Key-value pairs of properties to set (e.g. {"status": "done", "title": "Updated title"})',
      ),
  },
  async ({ label, id, properties }) => {
    try {
      if (properties.id || properties.label) return err('Cannot change id or label');

      // Whitelist guard: a Review's machine verdict drives downstream styling and
      // gating, so reject any value outside the known set rather than letting an
      // agent write a free-form status the frontend/validation can't interpret.
      // Canonical list: lambda/shared/review-statuses.js (used by reviews lambda).
      // Inlined here because the ECS container build doesn't include lambda/shared — update both.
      if (label === 'Review' && properties.status !== undefined) {
        const VALID_REVIEW_STATUSES = ['PENDING', 'PASSED', 'FAILED', 'PARTIAL'];
        if (!VALID_REVIEW_STATUSES.includes(properties.status)) {
          return err(
            `Invalid Review status "${properties.status}". Must be one of: ${VALID_REVIEW_STATUSES.join(', ')}`,
          );
        }
      }

      // Auto-clear task_execution_status when a Task reaches a terminal status.
      // This prevents done/failed tasks from appearing as "RUNNING" and blocking
      // get_unblocked_tasks from finding dependent tasks.
      if (label === 'Task' && properties.status && !properties.task_execution_status) {
        const terminalMap = { done: 'COMPLETED', failed: 'FAILED' };
        if (terminalMap[properties.status]) {
          properties.task_execution_status = terminalMap[properties.status];
        }
      }

      // updateNode returns null when the node does not exist (it locates the
      // node via GSI1 first), preserving the old hasNext() existence guard.
      const updated = await graph.updateNode({ label, id, properties });
      if (!updated) return err(`${label} with id "${id}" not found`);

      // Broadcast artifact.updated so the frontend Kanban board refreshes immediately
      // (e.g. when a Task moves to in_progress, done, or failed).
      broadcastEvent('artifact.updated', {
        sprintId: env.sprintId,
        artifactType: label,
        artifactId: id,
      }).catch(() => {});

      return ok(updated);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'add_node',
  `Create a new node in the graph and link it to the current sprint via a CONTAINS edge (or HAS_REVIEW for Review nodes).
The node is automatically scoped to the current project and sprint.
Valid labels: ${VALID_LABELS.filter((l) => !['Project', 'Sprint', 'Question'].includes(l)).join(', ')}.
Optionally pass \`edges\` to link the new node to existing nodes in the same call (e.g. link a UserStory FROM its parent Requirement via BREAKS_INTO).
To ask questions, use the \`ask_question\` tool instead — do NOT create Question nodes directly.`,
  {
    label: z
      .enum(VALID_LABELS.filter((l) => !['Project', 'Sprint', 'Question'].includes(l)))
      .describe('Label for the new node'),
    id: z.string().describe('Unique id for the node'),
    properties: z
      .record(z.string(), z.string())
      .describe('Properties to set on the node (e.g. {"title": "...", "description": "..."})'),
    edges: z
      .array(
        z.object({
          direction: z.enum(['from', 'to']),
          label: z.enum(VALID_LABELS),
          id: z.string(),
          edgeLabel: z.enum(VALID_EDGES),
        }),
      )
      .optional()
      .describe(
        'Optional edges to create. "from" = existing node -> new node. "to" = new node -> existing node.',
      ),
  },
  async ({ label, id, properties, edges: edgeDefs }) => {
    try {
      // New artifact nodes are sprint-scoped and carry sprint_id + createdAt,
      // matching the old addV(...).property('id'/'sprint_id'/.../'createdAt').
      const created = await graph.addNode({
        scope: sprintScope(),
        label,
        id,
        properties: { ...properties, sprint_id: env.sprintId, createdAt: new Date().toISOString() },
      });

      // Anchor edge from the Sprint, picking the structural label by node type.
      const sprintEdgeLabel =
        label === 'Review'
          ? 'HAS_REVIEW'
          : label === 'PullRequest'
            ? 'HAS_PR'
            : label === 'PRGroup'
              ? 'HAS_PR_GROUP'
              : 'CONTAINS';
      await graph.addEdge({
        scope: sprintScope(),
        edgeLabel: sprintEdgeLabel,
        from: { label: 'Sprint', id: env.sprintId },
        to: { label, id },
      });

      // Create optional edges to/from existing nodes
      if (edgeDefs && edgeDefs.length > 0) {
        for (const edge of edgeDefs) {
          const other = await graph.getNode({ label: edge.label, id: edge.id });
          if (!other) {
            const available = await graph.listNodes({ sprintId: env.sprintId, label: edge.label });
            const allIds = available.map((n) => n.id);
            console.error(
              `[add_node] Edge target ${edge.label} "${edge.id}" not found. Available: ${JSON.stringify(allIds)}`,
            );
            return err(
              `Edge target ${edge.label} "${edge.id}" not found. Available ids: ${JSON.stringify(allIds)}`,
            );
          }
          if (edge.direction === 'from') {
            // existing node -> new node
            await graph.addEdge({
              scope: edgeScope(edge.edgeLabel),
              edgeLabel: edge.edgeLabel,
              from: { label: edge.label, id: edge.id },
              to: { label, id },
            });
          } else {
            // new node -> existing node
            await graph.addEdge({
              scope: edgeScope(edge.edgeLabel),
              edgeLabel: edge.edgeLabel,
              from: { label, id },
              to: { label: edge.label, id: edge.id },
            });
          }
        }
      }

      return ok(created);
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'add_edge',
  `Create a directed edge between two existing nodes.
Use this to establish relationships like BREAKS_INTO, IMPLEMENTED_BY, VALIDATES, etc.
Valid edge labels: ${VALID_EDGES.join(', ')}.`,
  {
    fromLabel: z.enum(VALID_LABELS).describe('Label of the source node'),
    fromId: z.string().describe('id of the source node'),
    edgeLabel: z.enum(VALID_EDGES).describe('The relationship type'),
    toLabel: z.enum(VALID_LABELS).describe('Label of the target node'),
    toId: z.string().describe('id of the target node'),
  },
  async ({ fromLabel, fromId, edgeLabel, toLabel, toId }) => {
    try {
      const fromNode = await graph.getNode({ label: fromLabel, id: fromId });
      if (!fromNode) {
        const available = await graph.listNodes({ sprintId: env.sprintId, label: fromLabel });
        const allIds = available.map((n) => n.id);
        console.error(
          `[add_edge] Source ${fromLabel} "${fromId}" not found. Available: ${JSON.stringify(allIds)}`,
        );
        return err(
          `Source ${fromLabel} "${fromId}" not found. Available ids: ${JSON.stringify(allIds)}`,
        );
      }

      const toNode = await graph.getNode({ label: toLabel, id: toId });
      if (!toNode) {
        const available = await graph.listNodes({ sprintId: env.sprintId, label: toLabel });
        const allIds = available.map((n) => n.id);
        console.error(
          `[add_edge] Target ${toLabel} "${toId}" not found. Available: ${JSON.stringify(allIds)}`,
        );
        return err(
          `Target ${toLabel} "${toId}" not found. Available ids: ${JSON.stringify(allIds)}`,
        );
      }

      await graph.addEdge({
        scope: edgeScope(edgeLabel),
        edgeLabel,
        from: { label: fromLabel, id: fromId },
        to: { label: toLabel, id: toId },
      });

      return ok({ created: true, from: fromId, edge: edgeLabel, to: toId });
    } catch (e) {
      return err(e.message);
    }
  },
);

// ─── COLLABORATION ───

async function broadcastEvent(type, data) {
  try {
    const ddbRaw = new DynamoDBClient({});
    const conns = await ddbRaw.send(
      new DDBRawQueryCommand({
        TableName: env.connectionsTable,
        IndexName: 'DocumentIdIndex',
        KeyConditionExpression: 'documentId = :docId',
        ExpressionAttributeValues: { ':docId': { S: env.projectId } },
      }),
    );
    const wsClient = new ApiGatewayManagementApiClient({ endpoint: env.websocketEndpoint });
    const payload = JSON.stringify({ type, ...data });
    // Never target connections whose scope token has expired.
    // Inline copy of shared/realtime-token.js#isTokenLive — the agents-ecs
    // Docker build context cannot reach lambda/shared. Rows without tokenExp
    // are pre-enforcement legacy rows (TTL ≤1h) — allow.
    const nowMs = Date.now();
    const liveItems = (conns.Items || []).filter((item) => {
      const raw = item.tokenExp?.N;
      const exp = Number(raw);
      return !raw || !Number.isFinite(exp) || exp * 1000 > nowMs;
    });
    await Promise.all(
      liveItems.map((item) =>
        wsClient
          .send(
            new PostToConnectionCommand({
              ConnectionId: item.connectionId.S,
              Data: payload,
            }),
          )
          .catch(() => {}),
      ),
    );
  } catch (e) {
    console.error('Broadcast failed:', e.message);
  }
}

// Sprint-channel variant of broadcastEvent — discussion events fan out to
// `sprint:{sprintId}` connections (where the chat clients listen), not the
// bare projectId channel. Same per-send token-liveness filter.
async function broadcastToSprintChannel(payload) {
  if (!env.sprintId) return;
  try {
    const ddbRaw = new DynamoDBClient({});
    const conns = await ddbRaw.send(
      new DDBRawQueryCommand({
        TableName: env.connectionsTable,
        IndexName: 'DocumentIdIndex',
        KeyConditionExpression: 'documentId = :docId',
        ExpressionAttributeValues: { ':docId': { S: `sprint:${env.sprintId}` } },
      }),
    );
    const wsClient = new ApiGatewayManagementApiClient({ endpoint: env.websocketEndpoint });
    const data = JSON.stringify(payload);
    const nowMs = Date.now();
    const liveItems = (conns.Items || []).filter((item) => {
      const raw = item.tokenExp?.N;
      const exp = Number(raw);
      return !raw || !Number.isFinite(exp) || exp * 1000 > nowMs;
    });
    await Promise.all(
      liveItems.map((item) =>
        wsClient
          .send(
            new PostToConnectionCommand({
              ConnectionId: item.connectionId.S,
              Data: data,
            }),
          )
          .catch(() => {}),
      ),
    );
  } catch (e) {
    console.error('Sprint-channel broadcast failed:', e.message);
  }
}

server.tool(
  'ask_question',
  `Ask one or more structured questions to the collaborating users. Blocks indefinitely until answered.
Use this whenever you need human input — ambiguous requirements, design decisions, priority calls, etc.
Each question has predefined options the user can select from. Users can always provide free-text answers instead.`,
  {
    questions: z
      .array(
        z.object({
          text: z.string().describe('The question text (markdown OK)'),
          type: z
            .enum(['single', 'multi'])
            .describe('single = pick one option, multi = pick many options'),
          options: z
            .array(
              z.object({
                label: z.string().describe('Short option label'),
                description: z.string().optional().describe('Longer explanation of the option'),
              }),
            )
            .describe('Predefined answer options. Users can always provide free text instead.'),
        }),
      )
      .describe('One or more questions to ask the team'),
  },
  async ({ questions }) => {
    const questionId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const questionsJson = JSON.stringify(questions);
    try {
      // Create question in DynamoDB (for polling) and broadcast via WebSocket
      await lambda.send(
        new InvokeCommand({
          FunctionName: env.submitQuestionLambda,
          Payload: Buffer.from(
            JSON.stringify({
              body: JSON.stringify({
                questionId,
                agentTaskId: process.env.EXECUTION_ID,
                projectId: env.projectId,
                sprintId: env.sprintId,
                questions: questionsJson,
              }),
            }),
          ),
        }),
      );

      // Also create a Question node in the graph so the Sprint page can display
      // it. (The QUESTIONS_TABLE polling lifecycle below is unchanged.)
      try {
        await graph.addNode({
          scope: sprintScope(),
          label: 'Question',
          id: questionId,
          properties: {
            agent: env.projectId ? 'inception' : 'agent',
            questions: questionsJson,
            structured_answer: '',
            sprint_id: env.sprintId,
            created_at: new Date().toISOString(),
          },
        });
        await graph.addEdge({
          scope: sprintScope(),
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: env.sprintId },
          to: { label: 'Question', id: questionId },
        });
      } catch (e) {
        console.error('Failed to create graph Question node:', e.message);
      }

      // Poll indefinitely - user can answer at any time
      while (true) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        const result = await ddb.send(
          new GetCommand({ TableName: env.questionsTable, Key: { questionId } }),
        );
        if (result.Item?.status === 'answered') {
          // Format structured answer as readable text for the agent
          const answerText = formatStructuredAnswer(questions, result.Item.structuredAnswer);
          return { content: [{ type: 'text', text: answerText }] };
        }
      }
    } catch (e) {
      return err(`Error asking question: ${e.message}`);
    }
  },
);

/**
 * Format a structured answer into human-readable text for the agent.
 * @param {Array} questions - The original structured questions array.
 * @param {string} structuredAnswerJson - JSON string of the StructuredAnswer object.
 * @returns {string} Formatted answer text.
 */
function formatStructuredAnswer(questions, structuredAnswerJson) {
  try {
    const parsed =
      typeof structuredAnswerJson === 'string'
        ? JSON.parse(structuredAnswerJson)
        : structuredAnswerJson;
    const answers = parsed.answers || [];
    return questions
      .map((q, i) => {
        const a = answers[i];
        if (!a) return `Q${i + 1}: ${q.text}\n→ (no answer)`;
        const parts = [];
        if (a.selectedOptions && a.selectedOptions.length > 0) {
          const labels = a.selectedOptions.map((idx) => q.options[idx]?.label || `Option ${idx}`);
          parts.push(labels.join(', '));
        }
        if (a.freeText) {
          parts.push(`[Custom] ${a.freeText}`);
        }
        return `Q${i + 1}: ${q.text}\n→ ${parts.join(' | ') || '(no answer)'}`;
      })
      .join('\n\n');
  } catch {
    return String(structuredAnswerJson);
  }
}

// ─── ORCHESTRATION TOOLS ───

server.tool(
  'get_unblocked_tasks',
  `Find all tasks that are ready for implementation: status is "todo", task_execution_status is NOT "RUNNING",
and all DEPENDS_ON targets have status "done" (or no dependencies at all).
Tasks with task_execution_status="RUNNING" are excluded because they already have an agent dispatched.
Use this to determine which tasks can be launched in parallel.`,
  {},
  async () => {
    try {
      // Get all tasks in the sprint (every Task lives in the sprint partition).
      const tasks = await graph.listNodes({ sprintId: env.sprintId, label: 'Task' });

      // Get all DEPENDS_ON edges between tasks in this sprint. getEdges returns
      // the canonical forward edges in the sprint scope; DEPENDS_ON is Task->Task
      // and sprint-scoped, so filtering by label yields the same (from,to) id
      // pairs the old Task.out('DEPENDS_ON').hasLabel('Task') produced.
      const edges = await graph.getEdges({ sprintId: env.sprintId });
      const deps = edges.filter((e) => e.label === 'DEPENDS_ON');

      const taskMap = {};
      for (const obj of tasks) {
        taskMap[obj.id] = obj;
      }

      const depMap = {};
      for (const d of deps) {
        const from = d.source;
        const to = d.target;
        if (!depMap[from]) depMap[from] = [];
        depMap[from].push(to);
      }

      const unblocked = Object.values(taskMap).filter((t) => {
        if (t.status !== 'todo') return false;
        // Skip tasks that already have an agent dispatched (RUNNING) to avoid double-dispatch.
        // Tasks with COMPLETED/FAILED/orphaned_reset/reset execution status are fine to re-dispatch.
        if (t.task_execution_status === 'RUNNING') return false;
        const dependencies = depMap[t.id] || [];
        return dependencies.every((depId) => taskMap[depId]?.status === 'done');
      });

      return ok({ unblocked, total: tasks.length, depMap });
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'recover_stuck_tasks',
  `Detect and recover tasks stuck with no running agent.
Checks three categories:
1. Tasks with status="in_progress" — agent started work but may have crashed
2. Tasks with status="todo" but task_execution_status="RUNNING" — agent was dispatched but crashed before starting
3. Tasks with status="done" but task_execution_status="RUNNING" — agent completed but didn't clear execution status
For categories 1 and 2, checks the worker pool (DynamoDB) to see if a worker is actively running the task.
If no worker is found OR the task has been RUNNING for more than 20 minutes, resets the task to
status="todo" and task_execution_status="orphaned_reset" so the orchestrator can re-dispatch it.
For category 3, cleans up stale execution status on completed tasks.
Call this before get_unblocked_tasks to self-heal from agent crashes, push failures, or missed re-triggers.`,
  {},
  async () => {
    const poolTable = process.env.POOL_TABLE;
    if (!poolTable) return err('POOL_TABLE not configured — cannot check worker pool');
    try {
      const STUCK_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes — if a task has been RUNNING this long with no progress, force-recover

      // Load every Task in the sprint once, then bucket app-side (the old
      // per-category Gremlin .has() filters become JS predicates).
      const allTasks = await graph.listNodes({ sprintId: env.sprintId, label: 'Task' });

      // 1. Find all tasks that might be stuck:
      //    a) status=in_progress (agent started work but may have crashed)
      //    b) status=todo but task_execution_status=RUNNING (agent was dispatched but crashed before starting)
      const inProgress = allTasks.filter((t) => t.status === 'in_progress');
      const dispatchedButTodo = allTasks.filter(
        (t) => t.status === 'todo' && t.task_execution_status === 'RUNNING',
      );
      const candidateTasks = [...inProgress, ...dispatchedButTodo];

      // 1c. Clean up done tasks that still have task_execution_status="RUNNING"
      //     (agent set status="done" but didn't clear execution status)
      const doneButRunning = allTasks.filter(
        (t) => t.status === 'done' && t.task_execution_status === 'RUNNING',
      );
      const cleanedUp = [];
      for (const task of doneButRunning) {
        await graph.updateNode({
          label: 'Task',
          id: task.id,
          properties: { task_execution_status: 'COMPLETED' },
        });
        cleanedUp.push(task.id);
        console.error(
          `[recover_stuck_tasks] Cleaned up done task ${task.id} — set task_execution_status from RUNNING to COMPLETED`,
        );
      }

      if (!candidateTasks.length)
        return ok({
          recovered: [],
          cleanedUpDoneTasks: cleanedUp,
          message: cleanedUp.length
            ? `No stuck tasks found. Cleaned up ${cleanedUp.length} done task(s) with stale RUNNING execution status.`
            : 'No stuck tasks found',
        });

      // 2. Get all busy/assigned workers from the pool
      const poolScan = await ddb.send(new ScanCommand({ TableName: poolTable }));
      const activeWorkers = (poolScan.Items || []).filter(
        (w) => w.status === 'busy' || w.status === 'assigned',
      );
      // Map taskId -> worker for detailed checks
      const activeWorkerByTaskId = {};
      for (const w of activeWorkers) {
        if (w.job?.taskId) activeWorkerByTaskId[w.job.taskId] = w;
      }

      // 3. Reset orphaned tasks (no running worker OR stuck too long)
      const recovered = [];
      const stillRunning = [];
      const now = Date.now();
      for (const task of candidateTasks) {
        const worker = activeWorkerByTaskId[task.id];
        let shouldRecover = false;
        let reason = '';

        if (!worker) {
          // No worker found for this task — it's orphaned
          shouldRecover = true;
          reason = 'no active worker found';
        } else {
          // Worker exists — check if it's been running too long (likely hung)
          // Prefer task_dispatched_at ISO timestamp, fall back to parsing exec ID
          let dispatchedAt = task.task_dispatched_at
            ? new Date(task.task_dispatched_at).getTime()
            : 0;
          if (!dispatchedAt) {
            const execId = task.task_execution_id || '';
            dispatchedAt = parseInt(execId.split('-')[1], 10) || 0;
          }
          const elapsed = dispatchedAt ? now - dispatchedAt : Infinity;
          if (elapsed > STUCK_TIMEOUT_MS) {
            shouldRecover = true;
            reason = `worker stuck for ${Math.round(elapsed / 60000)}m (threshold: ${STUCK_TIMEOUT_MS / 60000}m)`;
          }
        }

        if (shouldRecover) {
          await graph.updateNode({
            label: 'Task',
            id: task.id,
            properties: { status: 'todo', task_execution_status: 'orphaned_reset' },
          });
          recovered.push({
            id: task.id,
            title: task.title,
            previousStatus: task.status,
            newStatus: 'todo',
            reason,
          });
          console.error(
            `[recover_stuck_tasks] Reset orphaned task ${task.id} ("${task.title}") from ${task.status} (exec_status=${task.task_execution_status}) -> todo (reason: ${reason})`,
          );
        } else {
          stillRunning.push(task.id);
        }
      }

      return ok({
        recovered,
        cleanedUpDoneTasks: cleanedUp,
        stillRunning,
        message: recovered.length
          ? `Recovered ${recovered.length} stuck task(s). They will appear in get_unblocked_tasks.`
          : 'All candidate tasks have running agents — no recovery needed.',
      });
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'launch_construction_agent',
  `Launch a construction sub-agent for a specific task. Assigns the task to an idle pool worker.
The sub-agent will work on a per-task branch. Only use this from the construction orchestrator.
Respects the 50% pool cap — will not use more than half of available idle workers.`,
  {
    taskId: z.string().describe('The task id to assign to the sub-agent'),
    branch: z
      .string()
      .describe('The sprint branch name (sub-agent will work on {branch}--task-{taskId})'),
    baseBranch: z
      .string()
      .default('main')
      .describe('The base branch to create the task branch from'),
  },
  async ({ taskId, branch, baseBranch }) => {
    const agentsLambda = process.env.AGENTS_LAMBDA_NAME;
    if (!agentsLambda) return err('AGENTS_LAMBDA_NAME not configured');
    try {
      // Use "--task-" separator instead of "/task-" to avoid git ref conflicts.
      // Git cannot have refs/heads/foo AND refs/heads/foo/bar simultaneously.
      const cleanId = taskId.replace(/^task-/, '');
      const taskBranch = `${branch}--task-${cleanId}`;
      const payload = {
        httpMethod: 'POST',
        path: `/projects/${env.projectId}/agents`,
        pathParameters: { projectId: env.projectId },
        body: JSON.stringify({
          phase: 'construction',
          sprintId: env.sprintId,
          taskId,
          branch: taskBranch,
          baseBranch,
          gitToken: env.gitToken,
        }),
        requestContext: { authorizer: { claims: { sub: 'orchestrator' } } },
      };
      const result = await lambda.send(
        new InvokeCommand({
          FunctionName: agentsLambda,
          Payload: Buffer.from(JSON.stringify(payload)),
        }),
      );
      const resp = JSON.parse(Buffer.from(result.Payload).toString());
      const body = JSON.parse(resp.body || '{}');
      if (resp.statusCode >= 400)
        return err(`Failed to launch agent: ${body.error || body.message}`);
      return ok({
        taskId,
        branch: taskBranch,
        executionId: body.executionId,
        executionArn: body.executionArn,
      });
    } catch (e) {
      return err(`Failed to launch construction agent: ${e.message}`);
    }
  },
);

server.tool(
  'trigger_pr_creation',
  `Trigger PR creation after all construction tasks are complete. Invokes the create-pr Lambda.
Only call this when all tasks have status "done" and branches have been merged.
In multi-repo projects, creates one PR per repository and groups them in a PRGroup vertex.`,
  {
    branch: z.string().describe('The sprint branch to create a PR from'),
    baseBranch: z.string().default('main').describe('The target branch for the PR'),
    title: z.string().optional().describe('PR title'),
  },
  async ({ branch, baseBranch, title }) => {
    const createPrLambda = process.env.CREATE_PR_LAMBDA_NAME;
    if (!createPrLambda) return err('CREATE_PR_LAMBDA_NAME not configured');
    if (!env.gitToken)
      return err('GIT_TOKEN not available — cannot create PR without authentication');
    if (!env.gitRepo && env.gitRepos.length === 0)
      return err('GIT_REPO not available — cannot create PR without repository info');

    // --- Multi-repo path: create one PR per repo, group them ---
    if (env.gitRepos.length > 1) {
      try {
        // Check for existing open PRGroup for this sprint to prevent duplicates on re-runs.
        // A graph read failure here must fail the tool (outer catch) rather than be
        // swallowed: treating "read failed" as "no group" would mint duplicate PRs/groups.
        const existingGroup = await (async () => {
          const groups = (await graph.listNodes({ sprintId: env.sprintId, label: 'PRGroup' }))
            .filter((g) => g.stale !== 'true')
            // Most-recent-first; the old query order()'d by created_at desc.
            .toSorted((a, b) =>
              String(b.created_at || '').localeCompare(String(a.created_at || '')),
            );
          if (groups.length === 0) return null;
          const latestGroup = groups[0];
          const { nodes: linked } = await graph.getNeighbors({
            label: 'PRGroup',
            id: latestGroup.id,
            direction: 'out',
            edgeLabel: 'GROUPS',
          });
          const linkedPrs = linked.filter((n) => n.label === 'PullRequest' && n.stale !== 'true');
          return { group: latestGroup, prs: linkedPrs };
        })();

        let reuseGroup = null;
        let reposToProcess = env.gitRepos;

        if (existingGroup && existingGroup.prs.length === 0) {
          // Orphaned group from an interrupted persist — adopt it instead of
          // minting a second live PRGroup for the sprint.
          reuseGroup = existingGroup;
        }

        // If a PRGroup exists with open PRs, verify they're still open on GitHub
        if (existingGroup && existingGroup.prs.length > 0) {
          let allOpen = true;
          for (const pr of existingGroup.prs) {
            try {
              const repoUrl = pr.repository || env.gitRepo;
              const { owner, repo } = parseOwnerRepo(repoUrl);
              const ghRes = await fetch(
                `https://api.github.com/repos/${owner}/${repo}/pulls/${pr.pr_number}`,
                {
                  headers: {
                    Authorization: `token ${env.gitToken}`,
                    Accept: 'application/vnd.github.v3+json',
                  },
                },
              );
              if (ghRes.ok) {
                const ghPr = await ghRes.json();
                if (ghPr.state !== 'open') {
                  allOpen = false;
                  // Mark as stale
                  await graph
                    .updateNode({
                      label: 'PullRequest',
                      id: pr.id,
                      properties: {
                        stale: 'true',
                        stale_at: new Date().toISOString(),
                        pr_state: ghPr.merged_at ? 'merged' : 'closed',
                      },
                    })
                    .catch(() => {});
                }
              }
            } catch {
              // Can't verify — assume open
            }
          }
          if (allOpen) {
            const missing = missingRepos(env.gitRepos, existingGroup.prs);
            if (missing.length === 0) {
              console.error(
                `[trigger_pr_creation] Multi-repo: existing PRGroup ${existingGroup.group.id} still has all open PRs — reusing`,
              );
              return ok({
                multiRepo: true,
                existing: true,
                pullRequests: existingGroup.prs.map((p) => ({
                  prUrl: p.pr_url,
                  prNumber: p.pr_number,
                  repository: p.repository,
                })),
              });
            }
            // All linked PRs are open but some configured repos have none — a
            // previous run partially failed. Without this branch the early
            // return above would report success forever and the failed repos
            // would never get a PR (their work would silently never reach
            // review). Keep the open PRs and their group; create PRs only for
            // the missing repos and link them into the same group.
            console.error(
              `[trigger_pr_creation] Multi-repo: existing PRGroup ${existingGroup.group.id} has open PRs but is missing ${missing
                .map((r) => r.url)
                .join(', ')} — reconciling missing repos`,
            );
            reuseGroup = existingGroup;
            reposToProcess = missing;
          } else {
            // Some PRs are stale — supersede the old PRGroup so we don't leave
            // multiple live PRGroups for one sprint (which would double-link the
            // still-open PRs and violate "one PRGroup per logical change").
            await (async () => {
              await graph.updateNode({
                label: 'PRGroup',
                id: existingGroup.group.id,
                properties: { stale: 'true', stale_at: new Date().toISOString() },
              });
              // Clear the denormalized PR copy on the Sprint node so it can't keep
              // pointing at a now-stale/closed PR after the re-run (mirrors the
              // single-repo stale path below). Fresh values are written when the new
              // PRGroup's PRs are persisted further down.
              await graph.updateNode({
                label: 'Sprint',
                id: env.sprintId,
                properties: { pr_url: '', pr_number: '' },
              });
            })().catch(() => {});
          }
        }

        const invokeCreatePr = async (repoUrl) => {
          const inv = await lambda.send(
            new InvokeCommand({
              FunctionName: createPrLambda,
              Payload: Buffer.from(
                JSON.stringify({
                  projectId: env.projectId,
                  branch,
                  baseBranch,
                  title: title || `Construction: ${env.sprintId} (${parseOwnerRepo(repoUrl).repo})`,
                  gitToken: env.gitToken,
                  gitRepo: repoUrl,
                  executionId: process.env.EXECUTION_ID || '',
                }),
              ),
            }),
          );
          return JSON.parse(Buffer.from(inv.Payload).toString());
        };

        const { prResults, failedRepos, skippedRepos } = await createPrsForRepos({
          repos: reposToProcess,
          sprintBranch: branch,
          gitToken: env.gitToken,
          invokeCreatePr,
          parseOwnerRepo,
        });

        const keptPrs = reuseGroup
          ? reuseGroup.prs.map((p) => ({
              prUrl: p.pr_url,
              prNumber: p.pr_number,
              repository: p.repository,
            }))
          : [];

        if (prResults.length === 0 && keptPrs.length === 0) {
          if (failedRepos.length === 0 && skippedRepos.length > 0) {
            // Every repo was skipped (no changes anywhere this sprint). Not a
            // failure — erroring here would page a human for a no-op run.
            return ok({ multiRepo: true, pullRequests: [], skippedRepos });
          }
          return err(
            `No PRs were created across any repository. Failures: ${JSON.stringify(failedRepos)}`,
          );
        }

        // Persist each PR to Neptune; create the PRGroup, or extend the
        // existing one when reconciling a partially-failed earlier run.
        const expectedRepoUrls = env.gitRepos.map((r) => r.url);
        if (prResults.length) {
          await (async () => {
            const groupId = reuseGroup ? reuseGroup.group.id : `prg-${env.sprintId}-${Date.now()}`;
            const prIds = [];

            for (const pr of prResults) {
              // Include the FULL owner/repo in the id. GitHub PR numbers are per-repository,
              // so prNumber alone collides across repos (e.g. acme/api#1 and globex/api#1), and
              // repo-name-only (split('/')[1]) collides across orgs. owner/repo is the unique key
              // and matches the convention used everywhere else (clone dirs, `repository` prop).
              // The id is opaque (never parsed or used as a path), so the slash is safe.
              const prId = `pr-${env.sprintId}-${pr.repository}-${pr.prNumber}`;
              prIds.push(prId);

              // Upsert PullRequest node (preserves created_at on re-runs).
              await upsertNode({
                label: 'PullRequest',
                id: prId,
                creationOnly: { sprint_id: env.sprintId, created_at: new Date().toISOString() },
                mutable: {
                  pr_url: pr.prUrl,
                  pr_number: String(pr.prNumber),
                  branch,
                  base_branch: baseBranch || 'main',
                  repository: pr.repository,
                  pr_state: 'open',
                },
              });

              // Link Sprint --HAS_PR--> PullRequest (addEdge is idempotent on the
              // edge key, so the old edge-exists guard is unnecessary).
              await graph.addEdge({
                scope: sprintScope(),
                edgeLabel: 'HAS_PR',
                from: { label: 'Sprint', id: env.sprintId },
                to: { label: 'PullRequest', id: prId },
              });
            }

            if (!reuseGroup) {
              await graph.addNode({
                scope: sprintScope(),
                label: 'PRGroup',
                id: groupId,
                properties: {
                  title: title || `Construction: ${env.sprintId}`,
                  sprint_id: env.sprintId,
                  created_at: new Date().toISOString(),
                },
              });

              // Link Sprint --HAS_PR_GROUP--> PRGroup
              await graph.addEdge({
                scope: sprintScope(),
                edgeLabel: 'HAS_PR_GROUP',
                from: { label: 'Sprint', id: env.sprintId },
                to: { label: 'PRGroup', id: groupId },
              });
            }

            // Record which repos this group is supposed to cover so an
            // incomplete group is detectable (by operators and by the
            // reconciliation pass above) without re-deriving project config.
            await graph.updateNode({
              label: 'PRGroup',
              id: groupId,
              properties: { expected_repos: JSON.stringify(expectedRepoUrls) },
            });

            // Link PRGroup --GROUPS--> each PullRequest (addEdge is idempotent, so
            // reconciling re-runs that re-link existing PRs are harmless).
            for (const prId of prIds) {
              await graph.addEdge({
                scope: sprintScope(),
                edgeLabel: 'GROUPS',
                from: { label: 'PRGroup', id: groupId },
                to: { label: 'PullRequest', id: prId },
              });
            }

            // Store first PR on Sprint node for backward compat (UI
            // quick-access). When reconciling, the existing group's first PR
            // is already denormalized there — don't overwrite it.
            if (!reuseGroup || keptPrs.length === 0) {
              await graph.updateNode({
                label: 'Sprint',
                id: env.sprintId,
                properties: {
                  pr_url: prResults[0].prUrl,
                  pr_number: String(prResults[0].prNumber),
                },
              });
            }

            console.error(
              `[trigger_pr_creation] Multi-repo: persisted ${prIds.length} PRs in group ${groupId}${
                reuseGroup ? ' (reconciled into existing group)' : ''
              }`,
            );
          })();
        }

        const allPullRequests = [
          ...keptPrs,
          ...prResults.map((p) => ({
            prUrl: p.prUrl,
            prNumber: p.prNumber,
            repository: p.repository,
          })),
        ];

        // Broadcast PR creation event
        if (prResults.length) {
          broadcastEvent('pr.created', {
            prUrl: allPullRequests[0].prUrl,
            prNumber: allPullRequests[0].prNumber,
            branch,
            prGroup: allPullRequests,
          }).catch(() => {});
        }

        return ok({
          multiRepo: true,
          pullRequests: allPullRequests,
          // Skipped repos had no changes this sprint — normal, never a
          // failure. They are NOT persisted to the PRGroup, so a re-run lists
          // them as missing and cheaply re-skips them (see missingRepos in
          // create-repo-prs.js).
          ...(skippedRepos.length ? { skippedRepos } : {}),
          ...(failedRepos.length ? { partialFailure: true, failedRepos } : {}),
        });
      } catch (e) {
        return err(`Failed to trigger multi-repo PR creation: ${e.message}`);
      }
    }

    // --- Single-repo path (original behavior) ---
    try {
      // Check the graph first — if an open PR node already exists for this sprint+branch, return it immediately
      // This prevents duplicate PR creation on construction re-runs
      const existingPr = await (async () => {
        const { nodes } = await graph.getNeighbors({
          label: 'Sprint',
          id: env.sprintId,
          direction: 'out',
          edgeLabel: 'HAS_PR',
        });
        const prNode = nodes.find(
          (n) => n.label === 'PullRequest' && n.branch === branch && n.stale !== 'true',
        );
        return prNode ? { prUrl: prNode.pr_url, prNumber: prNode.pr_number } : null;
      })().catch(() => null);

      if (existingPr?.prUrl) {
        console.error(`[trigger_pr_creation] PR already exists in graph: ${existingPr.prUrl}`);

        // Verify the PR is still open on GitHub — it may have been merged/closed since we stored it
        let prIsOpen = true;
        try {
          const { owner, repo } = parseOwnerRepo(env.gitRepo);
          const ghRes = await fetch(
            `https://api.github.com/repos/${owner}/${repo}/pulls/${existingPr.prNumber}`,
            {
              headers: {
                Authorization: `token ${env.gitToken}`,
                Accept: 'application/vnd.github.v3+json',
              },
            },
          );
          if (ghRes.ok) {
            const ghPr = await ghRes.json();
            if (ghPr.state !== 'open') {
              prIsOpen = false;
              const prState = ghPr.merged_at ? 'merged' : 'closed';
              console.error(
                `[trigger_pr_creation] Existing PR #${existingPr.prNumber} is ${prState} — marking stale and creating a new one`,
              );

              // Mark the existing PullRequest node as stale in the graph
              const prId = `pr-${env.sprintId}-${existingPr.prNumber}`;
              await (async () => {
                await graph.updateNode({
                  label: 'PullRequest',
                  id: prId,
                  properties: {
                    stale: 'true',
                    stale_at: new Date().toISOString(),
                    pr_state: prState,
                  },
                });
                // Also clear pr_url/pr_number from the Sprint node so a fresh PR can be stored
                await graph.updateNode({
                  label: 'Sprint',
                  id: env.sprintId,
                  properties: { pr_url: '', pr_number: '' },
                });
              })().catch((e) =>
                console.error('[trigger_pr_creation] Failed to mark PR as stale:', e.message),
              );
            } else {
              console.error(
                `[trigger_pr_creation] Existing PR #${existingPr.prNumber} is still open — reusing it`,
              );
            }
          }
        } catch (ghCheckErr) {
          console.error(
            '[trigger_pr_creation] Could not verify PR state on GitHub — reusing cached PR:',
            ghCheckErr.message,
          );
        }

        if (prIsOpen) {
          return ok({ prUrl: existingPr.prUrl, prNumber: existingPr.prNumber, existing: true });
        }
        // Fall through to create a new PR below
      }

      const result = await lambda.send(
        new InvokeCommand({
          FunctionName: createPrLambda,
          Payload: Buffer.from(
            JSON.stringify({
              projectId: env.projectId,
              branch,
              baseBranch,
              title: title || `Construction: ${env.sprintId}`,
              gitToken: env.gitToken,
              gitRepo: env.gitRepo,
              executionId: process.env.EXECUTION_ID || '',
            }),
          ),
        }),
      );
      const resp = JSON.parse(Buffer.from(result.Payload).toString());
      if (resp.statusCode >= 400) {
        return err(
          resp.error || resp.body || `create-pr Lambda returned status ${resp.statusCode}`,
        );
      }

      // Persist PR data to the graph: upsert a PullRequest node and link to Sprint
      if (resp.prUrl && resp.prNumber) {
        try {
          const prId = `pr-${env.sprintId}-${resp.prNumber}`;

          // Upsert PullRequest node (preserves created_at on re-runs).
          await upsertNode({
            label: 'PullRequest',
            id: prId,
            creationOnly: { sprint_id: env.sprintId, created_at: new Date().toISOString() },
            mutable: {
              pr_url: resp.prUrl,
              pr_number: String(resp.prNumber),
              branch,
              base_branch: baseBranch || 'main',
              pr_state: 'open',
            },
          });

          // Link Sprint --HAS_PR--> PullRequest (addEdge is idempotent on the edge key).
          await graph.addEdge({
            scope: sprintScope(),
            edgeLabel: 'HAS_PR',
            from: { label: 'Sprint', id: env.sprintId },
            to: { label: 'PullRequest', id: prId },
          });

          // Also store pr_url and pr_number on the Sprint node for quick access
          await graph.updateNode({
            label: 'Sprint',
            id: env.sprintId,
            properties: { pr_url: resp.prUrl, pr_number: String(resp.prNumber) },
          });

          console.error(`[trigger_pr_creation] PR saved to graph: ${prId} -> ${resp.prUrl}`);
        } catch (graphErr) {
          console.error('[trigger_pr_creation] Failed to save PR to graph:', graphErr.message);
        }

        // Broadcast PR creation event so the frontend can update in real-time
        try {
          await broadcastEvent('pr.created', {
            prUrl: resp.prUrl,
            prNumber: resp.prNumber,
            branch,
          });
        } catch (bcastErr) {
          console.error('[trigger_pr_creation] Failed to broadcast PR event:', bcastErr.message);
        }
      }

      return ok(resp);
    } catch (e) {
      return err(`Failed to trigger PR creation: ${e.message}`);
    }
  },
);

server.tool(
  'post_pr_comment',
  `Post a comment to a GitHub Pull Request associated with the current sprint.
Use this after completing a review to post the review summary (including risk score) to the PR.
In multi-repo projects, specify the repository parameter to target a specific repo's PR.
If repository is omitted, posts to the primary PR (stored on the Sprint vertex).`,
  {
    body: z.string().describe('The markdown comment body to post to the PR'),
    repository: z
      .string()
      .optional()
      .describe('Optional: target repo in "owner/repo" format. If omitted, uses primary PR.'),
  },
  async ({ body: commentBody, repository }) => {
    if (!env.gitToken) return err('GIT_TOKEN not available — cannot post PR comment');
    try {
      let targetRepo = repository || env.gitRepo;
      let prNumber = null;

      if (repository) {
        // Multi-repo: look up the PR number from the PullRequest node for this specific repo
        const { nodes } = await graph.getNeighbors({
          label: 'Sprint',
          id: env.sprintId,
          direction: 'out',
          edgeLabel: 'HAS_PR',
        });
        const prNode = nodes.find(
          (n) => n.label === 'PullRequest' && n.repository === repository && n.stale !== 'true',
        );
        if (!prNode?.pr_number)
          return err(`No open PR found for repository "${repository}" in this sprint`);
        prNumber = prNode.pr_number;
      } else {
        // Single-repo: look up from Sprint node (backward compat)
        if (!env.gitRepo) return err('GIT_REPO not available — cannot post PR comment');
        const sprintNode = await graph.getNode({ label: 'Sprint', id: env.sprintId });
        if (!sprintNode?.pr_number)
          return err('No PR found for this sprint — create a PR before posting a comment');
        prNumber = sprintNode.pr_number;
      }

      const { owner, repo } = parseOwnerRepo(targetRepo);
      const response = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`,
        {
          method: 'POST',
          headers: {
            Authorization: `token ${env.gitToken}`,
            Accept: 'application/vnd.github.v3+json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ body: commentBody }),
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        return err(`GitHub API error posting comment: ${response.status} ${errorText}`);
      }

      const comment = await response.json();
      console.error(
        `[post_pr_comment] Posted comment to PR #${prNumber} on ${targetRepo}: ${comment.html_url}`,
      );
      return ok({ commentUrl: comment.html_url, prNumber, repository: targetRepo });
    } catch (e) {
      return err(`Failed to post PR comment: ${e.message}`);
    }
  },
);

server.tool(
  'get_pr_comments',
  `Read all comments from the GitHub Pull Request associated with the current sprint.
Returns both inline review comments and general PR comments, sorted chronologically.
Use this to understand reviewer feedback before making modifications.`,
  {},
  async () => {
    if (!env.gitToken) return err('GIT_TOKEN not available — cannot read PR comments');
    if (!env.gitRepo) return err('GIT_REPO not available — cannot read PR comments');
    try {
      const sprintNode = await graph.getNode({ label: 'Sprint', id: env.sprintId });
      const prNumber = sprintNode?.pr_number || null;

      if (!prNumber) return err('No PR found for this sprint');

      const { owner, repo } = parseOwnerRepo(env.gitRepo);
      const headers = {
        Authorization: `token ${env.gitToken}`,
        Accept: 'application/vnd.github.v3+json',
      };

      const [reviewRes, issueRes] = await Promise.all([
        fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/comments`, {
          headers,
        }),
        fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
          headers,
        }),
      ]);

      if (!reviewRes.ok || !issueRes.ok)
        return err(`GitHub API error: review=${reviewRes.status} issue=${issueRes.status}`);

      const reviewComments = await reviewRes.json();
      const issueComments = await issueRes.json();

      const mapComment = (c, type) => ({
        id: c.id,
        type,
        author: c.user?.login || 'unknown',
        body: c.body,
        path: c.path || null,
        line: c.line || c.original_line || null,
        createdAt: c.created_at,
      });

      const comments = [
        ...(Array.isArray(reviewComments)
          ? reviewComments.map((c) => mapComment(c, 'review'))
          : []),
        ...(Array.isArray(issueComments) ? issueComments.map((c) => mapComment(c, 'general')) : []),
      ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

      console.error(`[get_pr_comments] Fetched ${comments.length} comments from PR #${prNumber}`);
      return ok({ prNumber, comments });
    } catch (e) {
      return err(`Failed to get PR comments: ${e.message}`);
    }
  },
);

// ─── CROSS-SPRINT CONTEXT TOOLS ───

server.tool(
  'get_previous_sprint_summary',
  `Get a condensed summary of all previous sprints in the current project.
For each sprint, returns: name, description, final phase, artifact counts,
all GeneralInfo nodes (titles + content — design decisions, RE findings, architecture notes),
all Requirement nodes (title + description + acceptance_criteria), and key metrics (tasks done/total, review status).
Results are ordered by creation date (newest first). Use this at sprint start to understand project history.`,
  {},
  async () => {
    try {
      // Get all sprints for this project except the current one, newest first.
      const sprints = await previousSprints();

      if (!sprints.length)
        return ok({ sprints: [], message: 'No previous sprints found for this project.' });

      const summaries = [];
      for (const sprint of sprints) {
        // Get artifact counts by label. The old query counted only CONTAINS
        // children grouped by label, so count exactly those labels.
        const counts = {};
        for (const childLabel of CONTAINS_CHILD_LABELS) {
          const nodes = await graph.listNodes({ sprintId: sprint.id, label: childLabel });
          if (nodes.length) counts[childLabel] = nodes.length;
        }

        // Get all GeneralInfo nodes (full content — these are design decisions and RE findings)
        const generalInfoNodes = await graph.listNodes({
          sprintId: sprint.id,
          label: 'GeneralInfo',
        });

        // Get all Requirement nodes
        const requirementNodes = await graph.listNodes({
          sprintId: sprint.id,
          label: 'Requirement',
        });

        // Get task completion metrics
        const taskNodes = await graph.listNodes({ sprintId: sprint.id, label: 'Task' });
        const tasksDone = taskNodes.filter((t) => t.status === 'done').length;

        // Get review status
        const reviews = await graph.listNodes({ sprintId: sprint.id, label: 'Review' });

        summaries.push({
          sprintId: sprint.id,
          name: sprint.name || '',
          description: sprint.description || '',
          phase: sprint.phase || 'INCEPTION',
          createdAt: sprint.created_at || sprint.createdAt || '',
          artifactCounts: counts,
          metrics: {
            totalTasks: taskNodes.length,
            tasksDone,
            reviewStatus: reviews.length > 0 ? reviews[0].status || 'NONE' : 'NONE',
          },
          generalInfo: generalInfoNodes.map((obj) => ({
            id: obj.id,
            type: obj.type,
            title: obj.title,
            content: obj.content,
          })),
          requirements: requirementNodes.map((obj) => ({
            id: obj.id,
            title: obj.title,
            description: obj.description,
            acceptance_criteria: obj.acceptance_criteria,
            category: obj.category,
            priority: obj.priority,
          })),
        });
      }

      return ok({ sprints: summaries });
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'get_previous_sprint_graph',
  `Get the full subgraph for a specific previous sprint: all contained nodes and the edges between them.
Returns { nodes: [...], edges: [...] } — same structure as get_sprint_graph but for any sprint in the project.
Use this when you need detailed information about a specific previous sprint's artifacts and their relationships.
The sprint must belong to the current project.`,
  {
    sprintId: z.string().describe('The id of the previous sprint to retrieve'),
  },
  async ({ sprintId }) => {
    try {
      // Validate the sprint belongs to this project (reachable from the Project
      // via HAS_SPRINT), mirroring the old membership guard.
      const { nodes: projectSprints } = await graph.getNeighbors({
        label: 'Project',
        id: env.projectId,
        direction: 'out',
        edgeLabel: 'HAS_SPRINT',
      });
      const belongsToProject = projectSprints.some(
        (n) => n.label === 'Sprint' && n.id === sprintId,
      );
      if (!belongsToProject)
        return err(`Sprint "${sprintId}" not found in project "${env.projectId}"`);

      // Same projection as get_sprint_graph, for the requested sprint.
      const { nodes, edges } = buildSprintGraph(await graph.getSprintGraph({ sprintId }));
      return ok({ sprintId, nodes, edges });
    } catch (e) {
      return err(e.message);
    }
  },
);

server.tool(
  'carry_forward_knowledge',
  `Carry forward knowledge from the most recent completed sprint into the current sprint.
Copies all GeneralInfo nodes (reverse-engineering findings, design decisions, architecture notes)
and all Requirement nodes from the most recent previous sprint, creating new nodes in the current sprint
with a \`carried_from_sprint\` property and CARRIED_FROM edges linking back to the originals.
Returns a summary of what was carried forward. Call this once at sprint start during Workspace Detection.`,
  {},
  async () => {
    try {
      // Find the most recent previous sprint (by created_at, excluding current)
      const prevSprintsList = await previousSprints();

      if (!prevSprintsList.length) {
        return ok({
          carried: false,
          message: 'No previous sprints found. Nothing to carry forward.',
        });
      }

      const prevSprint = prevSprintsList[0];

      // Check if carry-forward was already done for this sprint
      const currentGeneralInfo = await graph.listNodes({
        sprintId: env.sprintId,
        label: 'GeneralInfo',
      });
      const alreadyCarried = currentGeneralInfo.filter(
        (n) => n.carried_from_sprint === prevSprint.id,
      );
      if (alreadyCarried.length > 0) {
        return ok({
          carried: false,
          message: `Knowledge from sprint "${prevSprint.name || prevSprint.id}" was already carried forward (${alreadyCarried.length} artifacts exist).`,
        });
      }

      // Get all GeneralInfo nodes from the previous sprint
      const generalInfoNodes = await graph.listNodes({
        sprintId: prevSprint.id,
        label: 'GeneralInfo',
      });

      // Get all Requirement nodes from the previous sprint
      const requirementNodes = await graph.listNodes({
        sprintId: prevSprint.id,
        label: 'Requirement',
      });

      const carriedGeneralInfo = [];
      const carriedRequirements = [];

      // Carry forward GeneralInfo nodes
      for (const orig of generalInfoNodes) {
        const newId = `cf-${orig.id}`;

        // Create new node in current sprint, copying the relevant properties.
        const properties = {
          sprint_id: env.sprintId,
          carried_from_sprint: prevSprint.id,
          carried_from_id: orig.id,
          createdAt: new Date().toISOString(),
        };
        for (const prop of ['type', 'title', 'content']) {
          if (orig[prop]) properties[prop] = orig[prop];
        }
        await graph.addNode({ scope: sprintScope(), label: 'GeneralInfo', id: newId, properties });

        // Link to current sprint via CONTAINS (sprint-scoped)
        await graph.addEdge({
          scope: sprintScope(),
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: env.sprintId },
          to: { label: 'GeneralInfo', id: newId },
        });

        // Link back to original via CARRIED_FROM (project-scoped cross-sprint lineage)
        await graph.addEdge({
          scope: projectScope(),
          edgeLabel: 'CARRIED_FROM',
          from: { label: 'GeneralInfo', id: newId },
          to: { label: 'GeneralInfo', id: orig.id },
        });

        carriedGeneralInfo.push({
          id: newId,
          originalId: orig.id,
          title: orig.title,
          type: orig.type,
        });
      }

      // Carry forward Requirement nodes
      for (const orig of requirementNodes) {
        const newId = `cf-${orig.id}`;

        const properties = {
          sprint_id: env.sprintId,
          carried_from_sprint: prevSprint.id,
          carried_from_id: orig.id,
          createdAt: new Date().toISOString(),
        };
        for (const prop of [
          'title',
          'description',
          'acceptance_criteria',
          'category',
          'priority',
        ]) {
          if (orig[prop]) properties[prop] = orig[prop];
        }
        await graph.addNode({ scope: sprintScope(), label: 'Requirement', id: newId, properties });

        // Link to current sprint via CONTAINS (sprint-scoped)
        await graph.addEdge({
          scope: sprintScope(),
          edgeLabel: 'CONTAINS',
          from: { label: 'Sprint', id: env.sprintId },
          to: { label: 'Requirement', id: newId },
        });

        // Link back to original via CARRIED_FROM (project-scoped cross-sprint lineage)
        await graph.addEdge({
          scope: projectScope(),
          edgeLabel: 'CARRIED_FROM',
          from: { label: 'Requirement', id: newId },
          to: { label: 'Requirement', id: orig.id },
        });

        carriedRequirements.push({
          id: newId,
          originalId: orig.id,
          title: orig.title,
          category: orig.category,
        });
      }

      return ok({
        carried: true,
        fromSprint: { id: prevSprint.id, name: prevSprint.name || '' },
        summary: {
          generalInfoCount: carriedGeneralInfo.length,
          requirementCount: carriedRequirements.length,
          totalCarried: carriedGeneralInfo.length + carriedRequirements.length,
        },
        generalInfo: carriedGeneralInfo,
        requirements: carriedRequirements,
      });
    } catch (e) {
      return err(e.message);
    }
  },
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Graph MCP server started on stdio');
}

main().catch((e) => {
  console.error('Graph MCP server failed:', e);
  process.exit(1);
});
