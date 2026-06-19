import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Both images package the graph MCP server identically: the amd64 ECS pool image
// (Dockerfile) and the arm64 AgentCore image (Dockerfile.agentcore). The drift
// guards below run against BOTH so neither Dockerfile can silently stop copying a
// required local module or drift a vendored graph-ddb.js copy.
const DOCKERFILES = ['../Dockerfile', '../Dockerfile.agentcore'];

describe.each(DOCKERFILES)('image packaging (%s)', (dockerfileRel) => {
  const dockerfile = readFileSync(new URL(dockerfileRel, import.meta.url), 'utf8');

  it('copies every local module required (transitively) by index.js into the image', () => {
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
    // The image cannot see lambda/shared at runtime, so graph-ddb.js is vendored
    // as a sibling of each consumer: the MCP server (mcp-server-graph/) and the
    // ACP client / pool worker / workspace runner (agents-ecs/). This guard
    // prevents the copies from drifting.
    const canonical = readFileSync(new URL('../../shared/graph-ddb.js', import.meta.url), 'utf8');
    const vendoredPaths = ['../mcp-server-graph/graph-ddb.js', '../graph-ddb.js'];
    for (const relPath of vendoredPaths) {
      const vendored = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(vendored, `${relPath} drifted from lambda/shared/graph-ddb.js`).toBe(canonical);
    }
  });
});

// Each image runs a different entrypoint, so each must COPY the local modules
// that ITS entrypoint requires (transitively, the agents-ecs/-local ones). This
// guards against an entrypoint requiring a file the Dockerfile forgot to copy —
// which would crash the container at startup, not at build time.
describe('entrypoint local-module packaging per image', () => {
  const agentsDir = new URL('../', import.meta.url);

  // Resolve the transitive set of agents-ecs/-local *.js modules an entrypoint
  // requires via relative `./` requires. `./drivers` resolves to the drivers/
  // directory (copied wholesale), so it is treated specially by the caller.
  const localModuleClosure = (entryFile) => {
    const seen = new Set();
    const dirRequires = new Set();
    const queue = [entryFile];
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file) || dirRequires.has(file)) continue;
      let source;
      try {
        source = readFileSync(new URL(file, agentsDir), 'utf8');
      } catch {
        // A `./x` require with no matching `x.js` is a directory require
        // (e.g. ./drivers → drivers/index.js); record and skip file recursion.
        dirRequires.add(file.replace(/\.js$/, ''));
        continue;
      }
      seen.add(file);
      for (const m of source.matchAll(/require\('(?<path>\.\/[\w-]+)'\)/g)) {
        queue.push(`${m.groups.path.slice('./'.length)}.js`);
      }
    }
    seen.delete(entryFile);
    return { files: seen, dirRequires };
  };

  // All COPY lines that land local modules in /opt/acp-client/, joined so the
  // substring assertions below see every copied file (there are several such
  // COPY lines: package.json, the source modules, and drivers/).
  const acpClientCopyLine = (dockerfile) =>
    dockerfile
      .split('\n')
      .filter((line) => line.startsWith('COPY ') && line.includes('/opt/acp-client/'))
      .join('\n');

  it('the amd64 pool image (Dockerfile) copies every module pool-worker.js requires', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const { files, dirRequires } = localModuleClosure('pool-worker.js');
    const copyLine = acpClientCopyLine(dockerfile);
    for (const file of files) {
      expect(copyLine, `Dockerfile must COPY agents-ecs/${file}`).toContain(file);
    }
    if (dirRequires.has('./drivers')) {
      expect(dockerfile).toContain('COPY agents-ecs/drivers/ /opt/acp-client/drivers/');
    }
  });

  it('the arm64 AgentCore image (Dockerfile.agentcore) copies every module agentcore-server.js + workspace-runner.js require', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile.agentcore', import.meta.url), 'utf8');
    const copyLine = acpClientCopyLine(dockerfile);

    // The AgentCore entrypoint chain: agentcore-server.js spawns
    // workspace-runner.js, which spawns acp-client.js. Validate the union of
    // their local-module closures, plus the entrypoints themselves.
    const closures = ['agentcore-server.js', 'workspace-runner.js', 'acp-client.js'].map(
      localModuleClosure,
    );
    const required = new Set([
      'agentcore-server.js',
      'workspace-runner.js',
      'acp-client.js',
      ...closures.flatMap((c) => [...c.files]),
    ]);
    const dirRequires = new Set(closures.flatMap((c) => [...c.dirRequires]));

    for (const file of required) {
      expect(copyLine, `Dockerfile.agentcore must COPY agents-ecs/${file}`).toContain(file);
    }
    if (dirRequires.has('./drivers')) {
      expect(dockerfile).toContain('COPY agents-ecs/drivers/ /opt/acp-client/drivers/');
    }
    // shared/mcp-validator.js is required by acp-client.js and must be copied.
    expect(dockerfile).toContain('COPY shared/mcp-validator.js /opt/shared/mcp-validator.js');

    // The entrypoint and port contract.
    expect(dockerfile).toContain('ENTRYPOINT ["node", "/opt/acp-client/agentcore-server.js"]');
    expect(dockerfile).toContain('EXPOSE 8080');
    expect(dockerfile).toContain('/ping');
  });
});
