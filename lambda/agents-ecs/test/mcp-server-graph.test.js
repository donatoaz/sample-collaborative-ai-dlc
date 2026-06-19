import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const mcpServer = readFileSync(new URL('../mcp-server-graph/index.js', import.meta.url), 'utf8');

// mcp-server-graph/index.js starts an MCP server at import time (it is the
// container-side tool process), so these invariants are pinned at source
// level, matching the conventions of this workspace's tests.
describe('mcp-server-graph discussions integration', () => {
  it('registers Discussion/DiscussionMessage labels and the discussion edges', () => {
    expect(mcpServer).toContain("'Discussion',");
    expect(mcpServer).toContain("'DiscussionMessage',");
    expect(mcpServer).toContain("'HAS_DISCUSSION',");
    expect(mcpServer).toContain("'DISCUSSES',");
    expect(mcpServer).toContain("'HAS_MESSAGE',");
  });

  it('documents both vertex types and the discussion edges in DATA_MODEL', () => {
    expect(mcpServer).toMatch(/- Discussion: id, title \(nullable\), entity_type/);
    expect(mcpServer).toMatch(/- DiscussionMessage: id, content \(markdown\)/);
    expect(mcpServer).toMatch(/Sprint --HAS_DISCUSSION--> Discussion/);
    expect(mcpServer).toMatch(/Discussion --DISCUSSES--> /);
    expect(mcpServer).toMatch(/Discussion --HAS_MESSAGE--> DiscussionMessage/);
  });

  it('scopes list_nodes for Discussion/DiscussionMessage via the sprint-partition listNodes', () => {
    // Both labels are sprint-scoped nodes, so the generic branch lists them by
    // label within the sprint scope (the graph-ddb equivalent of the old
    // Sprint.out('HAS_DISCUSSION')[.out('HAS_MESSAGE')] traversals).
    const listNodesSrc = mcpServer.slice(
      mcpServer.indexOf("'list_nodes'"),
      mcpServer.indexOf("'post_discussion_message'"),
    );
    expect(listNodesSrc).toContain('graph.listNodes({ sprintId: env.sprintId, label })');
    expect(listNodesSrc).toMatch(/Discussion\/\s*\n?\s*\/\/\s*DiscussionMessage/);
  });

  it('registers the get_discussions tool (sprint-scoped, entityId filter, per-thread limit)', () => {
    expect(mcpServer).toContain("'get_discussions'");
    const toolSrc = mcpServer.slice(
      mcpServer.indexOf("'get_discussions'"),
      mcpServer.indexOf("'get_neighbors'"),
    );
    expect(toolSrc).toContain("graph.listNodes({ sprintId: env.sprintId, label: 'Discussion' })");
    expect(toolSrc).toContain('d.entity_id === entityId');
    expect(toolSrc).toContain("edgeLabel: 'HAS_MESSAGE'");
    expect(toolSrc).toContain('resolutionSummary');
    expect(toolSrc).toContain('messageCount');
  });

  it('includes Discussion in get_sprint_graph and filters the structural edge', () => {
    // get_sprint_graph delegates to graph.getSprintGraph (whole sprint
    // partition, so Discussion nodes + DISCUSSES edges are included) and
    // buildSprintGraph drops DiscussionMessage clutter and the structural
    // HAS_DISCUSSION / HAS_MESSAGE anchor edges.
    const sprintGraphSrc = mcpServer.slice(
      mcpServer.indexOf("'get_sprint_graph'"),
      mcpServer.indexOf("'find_nodes'"),
    );
    expect(sprintGraphSrc).toContain('graph.getSprintGraph({ sprintId: env.sprintId })');
    expect(mcpServer).toMatch(/STRUCTURAL_EDGES = \[[\s\S]*'HAS_DISCUSSION'[\s\S]*'HAS_MESSAGE'/);
    expect(mcpServer).toMatch(/n\.label !== 'DiscussionMessage'/);
  });
});

describe('post_discussion_message tool', () => {
  it("is registered and scoped to the assist run's discussion", () => {
    expect(mcpServer).toContain("'post_discussion_message'");
    const toolSrc = mcpServer.slice(
      mcpServer.indexOf("'post_discussion_message'"),
      mcpServer.indexOf('// ─── TRAVERSE ───'),
    );
    expect(toolSrc).toContain('process.env.DISCUSSION_ID');
    expect(toolSrc).toContain('discussionId !== jobDiscussionId');
    expect(toolSrc).toContain("author_type: 'agent'");
    // last_message_at is bumped on the Discussion node via the graph-ddb client.
    expect(toolSrc).toContain('last_message_at: now');
  });

  it('writes the fallback-guard marker file and broadcasts to the sprint channel', () => {
    const toolSrc = mcpServer.slice(
      mcpServer.indexOf("'post_discussion_message'"),
      mcpServer.indexOf('// ─── TRAVERSE ───'),
    );
    expect(toolSrc).toMatch(/discussion-posted-\$\{process\.env\.EXECUTION_ID/);
    expect(toolSrc).toContain('broadcastToSprintChannel({');
  });

  it('documents the DISCUSSION AgentRun phase in DATA_MODEL', () => {
    expect(mcpServer).toContain('phase (INCEPTION|CONSTRUCTION|REVIEW|DISCUSSION)');
  });
});
