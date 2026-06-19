import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('mcp-server-graph image packaging', () => {
  it('copies every local module required (transitively) by index.js into the ECS image', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const moduleDir = new URL('../mcp-server-graph/', import.meta.url);
    const localRequiresOf = (source) =>
      [...source.matchAll(/require\('(?<path>\.\/[\w-]+)'\)/g)].map(
        (match) => `${match.groups.path.slice('./'.length)}.js`,
      );

    const seen = new Set();
    const queue = ['index.js'];
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...localRequiresOf(readFileSync(new URL(file, moduleDir), 'utf8')));
    }
    seen.delete('index.js');

    expect([...seen]).toContain('create-repo-prs.js');
    expect([...seen]).toContain('merge-task-branches.js');

    const mcpCopyLine = dockerfile
      .split('\n')
      .find((line) => line.startsWith('COPY ') && line.includes('/opt/mcp-server-graph/'));

    for (const file of seen) {
      expect(mcpCopyLine).toContain(`mcp-server-graph/${file}`);
    }
  });

  it('keeps every vendored graph-ddb.js byte-identical to the canonical lambda/shared copy', () => {
    // The ECS image cannot see lambda/shared at runtime, so graph-ddb.js is vendored
    // as a sibling of each consumer: the MCP server (mcp-server-graph/) and the ACP
    // client / pool worker (agents-ecs/). This guard prevents the copies from drifting.
    const canonical = readFileSync(new URL('../../shared/graph-ddb.js', import.meta.url), 'utf8');
    const vendoredPaths = ['../mcp-server-graph/graph-ddb.js', '../graph-ddb.js'];
    for (const relPath of vendoredPaths) {
      const vendored = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(vendored, `${relPath} drifted from lambda/shared/graph-ddb.js`).toBe(canonical);
    }
  });
});
