import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cloneAndSetupBranch,
  repoAlreadyCloned,
  buildPrompt,
  getRepoUrlForDir,
} from '../workspace-runner.js';

const src = readFileSync(new URL('../workspace-runner.js', import.meta.url), 'utf8');

// workspace-runner.js mirrors pool-worker.js's per-job lifecycle (clone → build
// prompt → spawn acp-client → push) for the AgentCore path. The clone step must
// be IDEMPOTENT: on a RESUME invocation the repo is already cloned onto
// persistent /mnt/workspace session storage, so it must NOT re-clone over the
// agent's in-progress work.
//
// cloneAndSetupBranch takes an injectable `exec` (default execSync, mirroring
// branch-cleanup.js) so we can record the git commands it would run, while a
// REAL temp dir backs the .git existence check that drives the idempotency.

// A recording exec that returns canned output for the few commands the code
// inspects, on the simplest happy path.
function makeExec() {
  const commands = [];
  const exec = (cmd) => {
    commands.push(cmd);
    if (cmd.includes('git rev-parse HEAD')) return 'deadbeef\n';
    if (cmd.includes('git ls-remote --heads origin')) return 'abc123\trefs/heads/x\n';
    if (cmd.includes('git branch --show-current')) {
      const m = cmd.match(/git checkout (?:-b )?(\S+)/);
      return (m ? m[1] : '') + '\n';
    }
    return '';
  };
  return { exec, commands };
}

let tmpRoot;
beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'wsr-'));
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('workspace-runner clone idempotency (AgentCore resume)', () => {
  it('clones when the target dir has no existing repo (fresh invocation)', () => {
    const { exec, commands } = makeExec();
    const targetDir = join(tmpRoot, 'fresh'); // no .git → fresh

    cloneAndSetupBranch({ gitToken: 't', agentType: 'inception' }, 'owner/repo', targetDir, exec);

    const cloneCmds = commands.filter((c) => c.startsWith('git clone'));
    expect(cloneCmds).toHaveLength(1);
    expect(cloneCmds[0]).toContain('github.com/owner/repo.git');
    // No resume full-remote fetch on a fresh clone.
    expect(commands).not.toContain(`cd "${targetDir}" && git fetch origin`);
  });

  it('skips the clone and fast-forwards when the repo dir already exists (resume)', () => {
    const { exec, commands } = makeExec();
    const targetDir = join(tmpRoot, 'resumed');
    mkdirSync(join(targetDir, '.git'), { recursive: true }); // prior invocation left a repo

    cloneAndSetupBranch({ gitToken: 't', agentType: 'inception' }, 'owner/repo', targetDir, exec);

    // The critical assertion: NO git clone is issued over the persisted workspace.
    expect(commands.filter((c) => c.startsWith('git clone'))).toHaveLength(0);
    // Instead it refreshes the (rotated-token) remote URL and fetches.
    expect(
      commands.some((c) => c.includes('git remote set-url origin') && c.includes('owner/repo')),
    ).toBe(true);
    expect(commands).toContain(`cd "${targetDir}" && git fetch origin`);
  });

  it('repoAlreadyCloned is true only when a .git dir is present', () => {
    const withGit = join(tmpRoot, 'with');
    const without = join(tmpRoot, 'without');
    mkdirSync(join(withGit, '.git'), { recursive: true });
    mkdirSync(without, { recursive: true });
    expect(repoAlreadyCloned(withGit)).toBe(true);
    expect(repoAlreadyCloned(without)).toBe(false);
  });
});

describe('workspace-runner prompt building (parity with the pool path)', () => {
  it('builds a phase prompt and appends the discussions nudge for non-discussion phases', () => {
    const prompt = buildPrompt(
      { agentType: 'inception', description: 'Build a todo app', agentCli: 'kiro' },
      '.kiro/steering',
    );
    expect(prompt).toContain('You are the Inception Agent');
    expect(prompt).toContain('Build a todo app');
    expect(prompt).toContain('## TEAM DISCUSSIONS');
  });

  it('returns the discussion prompt (no nudge) for the discussion phase', () => {
    const prompt = buildPrompt(
      { agentType: 'discussion', discussionId: 'disc-1', command: 'summarize' },
      '.kiro/steering',
    );
    expect(prompt).toContain('discussion assistant');
    expect(prompt).toContain('post_discussion_message');
    // The discussion phase returns early — the generic nudge is not appended twice.
    expect(prompt).not.toContain('## TEAM DISCUSSIONS');
  });
});

describe('workspace-runner getRepoUrlForDir', () => {
  it('returns the single-repo url for single-repo jobs', () => {
    expect(getRepoUrlForDir({ gitRepo: 'o/r' }, '/workspace')).toBe('o/r');
  });

  it('derives owner/repo from the subdir in multi-repo mode', () => {
    const job = { gitRepos: [{ url: 'o/ui' }, { url: 'o/api' }] };
    expect(getRepoUrlForDir(job, '/workspace/o/api')).toBe('o/api');
  });
});

// Per-sprint dispatch-lock release (Phase E). releaseDispatchLock is not exported
// (it closes over the module DDB client), so — like the agents-ecs CJS wiring —
// it is pinned at the source level. The contract that matters for correctness:
// the lock is released ONLY at the proven-terminal point in runJob (after the
// status writes), keyed on job.sprintId, setting status='released'.
describe('workspace-runner dispatch-lock release (AgentCore terminal completion)', () => {
  it('releases the lock keyed on sprintId, setting status=released', () => {
    expect(src).toMatch(/async function releaseDispatchLock\(job\)/);
    const fn = src.slice(
      src.indexOf('async function releaseDispatchLock('),
      src.indexOf('async function updateAgentRunStatus('),
    );
    expect(fn).toMatch(/process\.env\.AGENT_LOCK_TABLE/);
    expect(fn).toMatch(/Key:\s*\{\s*sprintId:\s*job\.sprintId\s*\}/);
    expect(fn).toMatch(/':released':\s*'released'/);
    // No-op when the table or sprintId is absent (a missed release self-heals via TTL).
    expect(fn).toMatch(/if \(!lockTable \|\| !job\.sprintId\) return;/);
  });

  it('calls releaseDispatchLock only after the terminal status writes in runJob', () => {
    const runJob = src.slice(src.indexOf('async function runJob(job)'), src.length);
    const release = runJob.indexOf('await releaseDispatchLock(job)');
    expect(release).toBeGreaterThan(-1);
    // Release comes AFTER saveStatus + updateAgentRunStatus (the run is terminal).
    expect(runJob.indexOf('await saveStatus(')).toBeLessThan(release);
    expect(runJob.indexOf('await updateAgentRunStatus(')).toBeLessThan(release);
  });
});
