# Agent Compute Migration: ECS Warm Pool to Bedrock AgentCore

This document describes the migration of the AI-DLC agent compute from an
always-on Amazon ECS Fargate warm pool to Amazon Bedrock AgentCore Runtime. It
fixes the runtime contract, the dispatch/resume architecture, and the phased
rollout so the change can be implemented and reviewed against a single contract.
See [Architecture](architecture.md) for how agent compute fits into the wider
platform, and [Graph Store Migration](graph-store-migration.md) for the data
layer this builds on.

## Motivation

Today the agent runs as a **warm pool** of long-lived Fargate tasks
(`POOL_SIZE=5`, 1 vCPU / 2 GB each) that poll a DynamoDB "mailbox" in a
`while (true)` loop. There is no ECS Service, no autoscaling, and no
scale-to-zero — the pool bills around the clock (~$180/mo) whether or not any
agent work exists. Worse, the human-in-the-loop path pins a whole task alive
for the entire human think-time: the `ask_question` MCP tool blocks in-process
(`timeoutMs: 0`), busy-polling DynamoDB until a human answers.

AgentCore Runtime is purpose-built for this shape: it runs a container **only
while a session is active**, bills per-use, scales to zero between runs, and
runs off-VPC (`network_mode = PUBLIC`). Migrating to it removes the idle cost
and — by taking the agent out of the VPC — removes the largest remaining NAT
gateway consumer (see D5 in [open-decisions](open-decisions.md)).

## The verified AgentCore contract

All facts below were confirmed against the AgentCore docs and the
`hashicorp/aws` v6.51 provider (resource `aws_bedrockagentcore_agent_runtime`).

### Container service contract (HTTP protocol)

- **Host/port:** `0.0.0.0:8080`.
- **Platform:** **ARM64** container (required).
- **`POST /invocations`** — primary entry point. Receives a JSON payload,
  returns JSON or SSE. The `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header
  carries the session id.
- **`GET /ping`** — health/liveness. Returns `{ "status": ..., "time_of_last_update": ... }`
  with two relevant states:
  - `Healthy` — ready for new work.
  - `HealthyBusy` — operational but working an async/background task; **the
    runtime session is considered active and is NOT torn down**.

This `HealthyBusy` semantic is the linchpin. `POST /invocations` does **not**
have to hold the connection open for a 45-minute run. It kicks the job off in
the background, returns immediately, and the container reports `HealthyBusy` on
`/ping` for as long as the agent is working. AgentCore keeps the session warm
(up to the 8-hour ceiling) while busy and reclaims it when the agent finishes
and `/ping` returns to `Healthy` (or the process exits).

### Invocation (`InvokeAgentRuntime`)

- Async fire-and-forget: the dispatcher calls it and returns; progress streams
  out-of-band over WebSocket as today.
- **`runtimeSessionId`: minimum length 33 characters**, max 256. Our
  `executionId` (`exec-<ts>-<rand>`) can be shorter, so the session id must be
  derived/padded to ≥33 chars (see "Session identity" below).
- `payload`: up to 100 MB (we send a small JSON job blob).
- IAM action: `bedrock-agentcore:InvokeAgentRuntime`.

### Provisioning (`aws_bedrockagentcore_agent_runtime`)

- `container_configuration.container_uri` → our ECR image.
- `network_configuration.network_mode = "PUBLIC"` → runs **off-VPC** (no NAT).
- `protocol_configuration.server_protocol = "HTTP"`.
- `filesystem_configuration.session_storage { mount_path = "/mnt/workspace" }`
  → managed session storage, persistent across invocations of the same session
  (this is the resume substrate; see D2).
- `lifecycle_configuration.max_lifetime` → cap the 8-hour ceiling explicitly.
- `environment_variables` → the table names / lambda names / SSM paths the agent
  needs (replaces the ECS task-def env).

## Target architecture

```
                          new job                       answer submitted
                             │                                 │
                  POST /…/agents (agents lambda)      answer-question lambda
                             │                                 │
                             ▼                                 │
                   ┌──────────────────┐                        │
                   │  FIFO SQS queue  │  MessageGroupId =       │
                   │  (jobs)          │  sprintId               │
                   └────────┬─────────┘                        │
                            ▼                                   ▼
                   ┌─────────────────────────────────────────────────┐
                   │  dispatcher lambda                               │
                   │  - acquire per-sprint dispatch lock (cond. write)│
                   │  - InvokeAgentRuntime(runtimeSessionId, payload) │
                   │  - on lock-held: return batchItemFailure (retry) │
                   └────────────────────────┬────────────────────────┘
                                             ▼  (async)
                   ┌─────────────────────────────────────────────────┐
                   │  AgentCore Runtime  (network_mode = PUBLIC)      │
                   │  POST /invocations → background job → HealthyBusy│
                   │  session storage at /mnt/workspace               │
                   │  spawns: agent CLI (ACP) + graph MCP server      │
                   │  streams progress → WebSocket (as today)         │
                   │  status/results → DynamoDB graph + AgentOutputs  │
                   └─────────────────────────────────────────────────┘
```

### Components

**FIFO SQS queue (new).** Replaces the pool-table mailbox and the
`findIdleWorkers` / `ensurePoolSize` / `RunTask` machinery in
`lambda/agents/index.js`. `MessageGroupId = sprintId` serializes dispatch per
sprint. Producers: the `agents` lambda (new job).

**Dispatcher lambda (new).** Two triggers:
1. **New-job** — SQS event source from the FIFO queue.
2. **Resume** — invoked by `answer-question` when a human answers (the agent
   that asked has already exited, so this re-invokes its session).

Both paths call `InvokeAgentRuntime` with the sprint's `runtimeSessionId`. The
dispatcher takes a **per-sprint dispatch lock** before invoking (see below).

**AgentCore Runtime (new, replaces the ECS task def + pool).** A repackaging of
the existing agent bundle (agent CLIs + `uv`/Python + graph MCP server +
drivers) behind the `POST /invocations` + `GET /ping` contract. The session
logic is the existing `acp-client.js` flow; only the *outer loop* changes —
from "poll a mailbox forever" to "handle one invocation, report HealthyBusy
while working, go idle when done."

### Session identity and serialization (resolves D1)

- **`runtimeSessionId` = a deterministic, ≥33-char id derived from `sprintId`**
  (e.g. `sprint-<sprintId>-<fixed-pad>` or a hash), so every invocation for a
  sprint — initial run and post-answer resume — routes to the **same session**
  and therefore the same `/mnt/workspace`. One sprint → one session → one
  workspace.
- **Per-sprint dispatch lock.** FIFO `MessageGroupId` only serializes a message
  while its consumer holds it in flight; because we invoke **async** and return,
  the message is gone before the agent finishes, so FIFO alone would let a
  second job for the same sprint dispatch while the first is still running. The
  dispatcher therefore does a DynamoDB conditional write (`status = running` for
  the sprint) before invoking; if the sprint is already running it returns the
  message as a `batchItemFailure` (SQS redelivers with backoff) rather than
  dispatching. The agent's completion/teardown path clears the lock to release
  the next job. This makes "one agent per sprint at a time" an actual guarantee.
  - The **resume** path is inherently safe regardless: the agent that asked the
    question has already torn down, so nothing is running when the answer
    re-invokes the session.

### Human-in-the-loop: teardown / resume boundary (Option B)

This is the largest behavioral change. Today `ask_question` busy-polls forever.
Under AgentCore it becomes a **boundary**:

1. The agent calls `ask_question`. The tool submits the question (existing
   `submit-question` lambda → `QUESTIONS_TABLE`, WebSocket broadcast) **and then
   causes the agent to stop** — the run ends, `/ping` returns to `Healthy`, and
   AgentCore reclaims the active session (its `/mnt/workspace` persists).
2. A human answers via `answer-question`, which now **also triggers the
   dispatcher** (resume path). The dispatcher calls `InvokeAgentRuntime` on the
   **same `runtimeSessionId`**.
3. The agent restarts against the persisted workspace and rebuilds its
   conversational context from the graph (it already calls `get_sprint_graph`
   at the start of every run — see D2 and `session-continuity`), reads the
   submitted answer from `QUESTIONS_TABLE`, and continues.

No in-memory snapshot is needed — the graph is the memory, and the workspace is
on session storage. (Residual risk: a version-update wipes session storage and a
mid-construction pause could strand uncommitted edits; left as a documented D2
risk, mitigated only if it proves likely — e.g. by committing before pausing.)

### What is retired

- The pool poll/heartbeat/idle/drain loop in `pool-worker.js`, the **pool
  table**, and the `pgrep` long-running healthcheck.
- `findIdleWorkers`, `assignJobToWorker`, `launchPoolWorker`, `ensurePoolSize`,
  `cleanupStaleWorkers`, and the `ECS RunTask` path in `lambda/agents/index.js`.
- The ECS cluster / task-def for agents (`terraform/modules/compute/agents`) and
  its ECS Exec (`ssmmessages`) IAM. The agent leaves the VPC.

### What is reused unchanged

- The whole ACP session: `acp-client.js` driving the agent CLI over JSON-RPC,
  the graph MCP server child, `setupWorkspace` (git clone), the WebSocket
  progress broadcast, and `saveStatus` writing AgentRun/Sprint/Task status to
  the DynamoDB graph + `AGENT_OUTPUTS_TABLE`.
- The self-contained `job` blob as the unit of work (now an `/invocations`
  payload instead of a mailbox row).

## Phased rollout

1. **Phase A — runtime entrypoint.** Add an HTTP server entrypoint implementing
   `POST /invocations` + `GET /ping` (HealthyBusy while a job runs), wrapping the
   existing one-shot session logic. Make the `/workspace` path configurable
   (`/mnt/workspace` on AgentCore). No infra change; unit-tested in isolation.
2. **Phase B — image.** ARM64 build of the agent bundle for the new entrypoint
   (the CLIs, `uv`, graph MCP server, drivers — same contents, new outer loop).
   `Dockerfile.agentcore` mirrors the pool `Dockerfile` but runs
   `agentcore-server.js` on port 8080 (HTTP `/ping` healthcheck) and
   parameterizes the arch-specific downloads (AWS CLI `aarch64` vs `x86_64`) by
   `$TARGETARCH`. The server spawns `workspace-runner.js` per `/invocations`,
   which performs the full per-job lifecycle the pool worker owns — git clone
   (idempotent on resume: skips the clone + fast-forwards when `/mnt/workspace`
   already holds the repo from a prior invocation), phase-prompt build, the
   `acp-client.js` session, then git push — without touching `pool-worker.js`
   (kept intact until Phase E). Terraform adds an **additive** second ECR repo
   (`<project>-agentcore-<env>`) + a `docker-build` module instance
   (`platform = "linux/arm64"`, `docker_file_path = Dockerfile.agentcore`),
   exposing the built image via the `agentcore_image_uri` output. The amd64 pool
   image + ECS task def are unchanged.
3. **Phase C — dispatch.** FIFO queue + dispatcher lambda (new-job + resume
   triggers) + per-sprint lock; rewire `agents` lambda to enqueue instead of
   `RunTask`; rewire `answer-question` to trigger resume.
4. **Phase D — runtime resource + IAM.** The ONLY remaining infra block is
   `aws_bedrockagentcore_agent_runtime` (PUBLIC, session storage, HTTP) with
   `container_configuration.container_uri` set to the Phase B
   `agentcore_image_uri` output — the ECR repo + ARM64 build already exist. Plus
   an execution role mirroring the task role's grants minus ECS Exec, and
   `bedrock-agentcore:InvokeAgentRuntime` on the dispatcher.
5. **Phase E — cutover + decommission.** Switch dispatch to AgentCore; remove
   the pool worker loop, pool table, and ECS agent module. This also unblocks
   the NAT-removal half of Phase 5 of the graph migration (the agent pool was
   the blocker; Yjs remains, gated on D8).

## Backward compatibility

Phases A–D are additive — the ECS pool keeps running until Phase E flips
dispatch. No user-facing API changes; status and progress flow over the same
WebSocket and DynamoDB paths. Rollback before Phase E is "keep using the pool";
after Phase E, rollback requires re-creating the ECS module.

## Open decisions

D1 (async invoke, duration, serialization) is **Decided** and implemented by the
session-identity + per-sprint-lock design above. D2 (session storage is Preview;
version-update wipe / 14-day idle expiry) is an accepted residual risk. See
[open-decisions](open-decisions.md).
