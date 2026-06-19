# Open Decisions

Decisions still under discussion for the cost-optimization replatform (moving
agent compute to Bedrock AgentCore and the graph store from Neptune to
DynamoDB). Each entry uses the RFC section schema from
`.github/ISSUE_TEMPLATE/rfc.yml`. Status is one of: Open, Decided, Deferred.

This document was generated during an unattended implementation session. The
DynamoDB graph-store work (see [Graph Store Migration](graph-store-migration.md))
was carried as far as it could go safely; the items below are the points where
a human decision is needed before the remaining phases proceed.

## D1 — AgentCore async invocation and maximum session duration

**Status:** Decided (2026-06-19). Async fire-and-forget invoke; 8-hour runtime
ceiling is ample; per-sprint serialization via FIFO `MessageGroupId=sprintId` +
a dispatch lock.

### Summary

Can a thin dispatcher Lambda invoke an AgentCore Runtime in fire-and-forget
(asynchronous) mode, and does the maximum session duration accommodate AI-DLC
agent runs (which today carry a 45-minute stale timeout and can block on a
human for far longer)?

### Motivation

The whole compute migration rests on this. If `InvokeAgentRuntime` must be held
open for the duration of the run, a dispatcher Lambda (15-minute ceiling)
cannot drive it, and the architecture changes. If the session has a hard
duration cap shorter than a long construction run, the run model must change.

### Detailed design

Leading assumption: invoke asynchronously, return immediately, and let the run
stream progress out-of-band (EventBridge to WebSocket, as today). The dispatcher
Lambda pulls a job off the FIFO queue, calls `InvokeAgentRuntime` with a
`runtimeSessionId`, and exits.

### Alternatives considered

A Step Functions state machine driving the invocation (the repo already has a
vestigial `waitForTaskToken` path in `answer-question.js`) if a Lambda cannot
fire-and-forget cleanly.

### Breaking changes

None to users; this is internal to the agent runtime.

### Resolution

Confirmed (2026-06-19):

- **Async invoke:** yes. The dispatcher Lambda calls `InvokeAgentRuntime`
  asynchronously, returns immediately, and the run streams progress out-of-band
  (EventBridge → WebSocket, as today). No need for the Step Functions /
  `waitForTaskToken` alternative.
- **Max duration:** AgentCore runs for **up to 8 hours** — far beyond the worst
  case (~45-minute construction runs), so the run model is unchanged. The
  45-minute stale timeout becomes a soft progress signal, not a hard cap.
- **Concurrent invocation on the same session:** handled by design, not relied
  on from the queue alone. The **resume** path is safe because the agent has
  already torn down when it asked its question — nothing is running when the
  answer re-invokes the session. For the remaining overlap risk (a second job
  for the same sprint, or a duplicate SQS delivery, dispatching while an agent
  is still running detached), FIFO `MessageGroupId = sprintId` serializes
  *dispatch* but NOT the detached runtime (we delete the message the moment we
  fire the async invoke). So the dispatcher takes a **per-sprint dispatch lock**:
  a DynamoDB conditional write (`status = running` for the sprint) before
  invoking; if the sprint is already running, the message is returned as a batch
  failure (SQS redelivers with backoff) rather than dispatched; the agent's
  completion/teardown path clears the lock to release the next job. This makes
  "one agent per sprint at a time" an actual guarantee.

### Implementation notes (for WS1 build)

- Dispatcher has two triggers: new-job (FIFO queue) and answer-submitted
  (resume) — both call `InvokeAgentRuntime` with `runtimeSessionId` keyed off
  the sprint/execution.
- The per-sprint lock item and the existing AgentRun/Sprint status writes should
  be reconciled (the lock can ride on the Sprint node's `current_agent_status`
  or a dedicated lock table — decide at build time).

## D2 — Managed session storage is in Preview

**Status:** Open

### Summary

The stop/resume cost win for human-in-the-loop waits depends on AgentCore
managed session storage, which is currently a Preview feature in us-west-2.

### Motivation

It was confirmed acceptable for us-west-2, but Preview status affects whether
we design the production path around it now or treat it as an enhancement.

### Detailed design

Mount session storage at `/mnt/workspace`; on a human question, persist and
exit; resume the same `runtimeSessionId` when the answer arrives. Note that the
agent already reconstructs working state from the graph on every run, so
session storage is an optimization (skip re-clone / re-install), not a
correctness requirement.

### Alternatives considered

Rely solely on graph-based reconstruction and a fresh `/workspace` each resume,
accepting the re-clone/re-install cost. This is the fallback if Preview status
is a blocker.

### Breaking changes

None.

### Open questions

Is Preview acceptable for the intended use of this sample? Confirm the 14-day
idle reset and the version-update wipe are acceptable (the latter was already
accepted as a tolerable casualty).

## D3 — Data backfill from Neptune to DynamoDB

**Status:** Decided — clean cutover, no backfill (Phase 4 is a no-op).

### Summary

Does the existing Neptune graph data need to be migrated into the DynamoDB
table, or is a clean cutover acceptable for this sample deployment?

### Motivation

A backfill script is real work and only worth building if existing deployments
carry graph data worth preserving. The phased plan reserves Phase 4 for this.

### Detailed design

If required: a one-time export traversal reading all vertices and edges from
Neptune and writing node + dual edge items into the table via BatchWrite,
respecting the scope/key schema in the migration doc.

### Alternatives considered

Clean cutover (new deployments start empty); operators re-run inception. Likely
fine for a sample/reference deployment.

### Breaking changes

If clean cutover, any existing in-flight sprint data in a deployed instance is
lost on migration.

### Open questions

Are there deployments with graph data that must survive the migration?

### Resolution

Confirmed (2026-06-19) there is no graph data in any live deployment at cutover
time — the validation account is greenfield and no production instance carries
in-flight sprint data worth preserving. **Phase 4 is therefore a no-op:** no
export/backfill script is built. New deployments start with an empty DynamoDB
graph table and operators re-run inception. If a future deployment ever needs to
preserve existing Neptune data, the backfill described above (export traversal ->
BatchWrite node + dual edge items) would have to be built at that point.

## D4 — `find_nodes` selectivity and GSI design

**Status:** Open

### Summary

`find_nodes(label, property, value)` is the only query with no scope anchor.
The plan covers it with a label-partitioned GSI (`NodeByLabelIndex`) plus an
application-side property filter. Is that sufficient, or is a
property-specific GSI warranted?

### Motivation

If `find_nodes` is called frequently with low selectivity (a label with many
nodes), the fetch-then-filter could read more than necessary.

### Detailed design

GSI2 partitions by `label`; the handler filters on the property in memory —
identical to the Gremlin path, which already pulled by label and filtered.

### Alternatives considered

A composite GSI keyed on `label#property` with the value as sort key, if a
specific high-volume property lookup emerges.

### Breaking changes

None; additional GSIs are additive.

### Open questions

What are the real call frequency and predicates for `find_nodes`? Not
statically determinable — needs runtime observation.

## D5 — NAT gateway removal and Cognito JWKS reachability

**Status:** Decided (split) — **(a) de-VPC the CRUD Lambdas: GO, no JWKS risk.
(b) Drop NAT: BLOCKED — two Fargate services still pin it, not one.**

### Summary

Investigated 2026-06-19 (read-only, against the actual Terraform + Lambda code).
The investigation overturned a premise this decision and the plan were built on,
so it splits into two independent parts:

- **(a) De-VPC the 16 VPC-attached Lambdas — safe, and the "Cognito JWKS
  reachability" risk does not apply to them at all.** The REST API does NOT
  verify JWTs in-Lambda; API Gateway's `COGNITO_USER_POOLS` authorizer
  (`terraform/modules/api/main.tf:18-22`) validates tokens out-of-band, and the
  CRUD Lambdas receive pre-validated claims via
  `event.requestContext.authorizer.claims`. They make **zero** JWKS/Cognito
  outbound calls. Their only data deps (DynamoDB, S3) are served by the existing
  **gateway** VPC endpoints (`terraform/modules/networking/vpc-endpoints/main.tf`),
  which work without NAT. So they can leave the VPC cleanly; they don't even need
  the internet they'd regain.

- **(b) Dropping NAT is blocked by BOTH remaining Fargate services, not just
  Yjs.** The plan's note ("de-VPC the Lambdas → only Yjs left in VPC → drop NAT")
  **overlooked the ECS agent pool**, which also runs in private subnets with
  `assignPublicIp: DISABLED` (`lambda/agents/index.js:227-232`) and depends on
  NAT for ECR pulls, Bedrock, SSM, CloudWatch Logs, and arbitrary agent-CLI HTTPS
  (git/npm/MCP). That egress set cannot be fully covered by interface endpoints.

### Detailed design

Two interface endpoints (`com.amazonaws.<region>.cognito-idp`, CloudWatch Logs)
do **not** exist today; the only VPC endpoints are the S3 + DynamoDB gateway
endpoints. There is no `cognito-idp` interface endpoint, and Cognito JWKS is a
public HTTPS endpoint that is **not** offered as an interface-endpoint service —
so any in-VPC JWKS fetch genuinely needs NAT (or public egress).

What pins NAT after Neptune is removed and the Lambdas leave the VPC:

1. **ECS agent pool** (`terraform/modules/compute/agents`) — the largest NAT
   consumer. Goes away from the VPC **only when workstream 1 (ECS → AgentCore)
   lands** — AgentCore runs the agent off-VPC, so this is gated on **D1**, not D5.
2. **Yjs server** (`terraform/modules/realtime/yjs-server`) — private subnets,
   `assign_public_ip = false`; needs ECR + CloudWatch Logs + a **Cognito JWKS**
   fetch (`lambda/yjs-server/server.js:33`, `aws-jwt-verify`). Gated on **D8**
   (Yjs is deferred).

### Decision

- **Phase 5 de-VPC step proceeds now** for the 16 Lambdas (15 in
  `terraform/modules/api/lambda/main.tf` + the agents orchestrator in
  `agents.tf`): remove `vpc_config`, the Neptune SG, and the now-dead
  `NEPTUNE_ENDPOINT` env / `neptune_statement` IAM. No JWKS work needed.
- **NAT gateways CANNOT be dropped under D5 alone.** Full NAT removal is gated on
  **both** workstream 1 (D1, removes the agent pool from the VPC) **and** the Yjs
  decision (D8). Until then, NAT stays.

### Alternatives considered

Keep a single NAT gateway as the interim state (still cheaper than prod's two)
once the Lambdas and Neptune are gone but the two Fargate services remain. Or,
for Yjs specifically, cache/proxy the JWKS or pin it to a public subnet — revisit
under D8. For the agent pool, interface endpoints (ecr.api, ecr.dkr, logs, ssm,
bedrock-runtime) would cover most egress but not arbitrary agent-CLI HTTPS, so
NAT-or-public-egress is effectively required while it stays in-VPC.

### Breaking changes

The de-VPC step itself is non-breaking for the Lambdas (auth is at API Gateway;
data over gateway endpoints). Dropping NAT prematurely WOULD break: ECS agent
task startup (ECR/Bedrock/SSM) and Yjs JWT verification (JWKS) — hence NAT is
retained until D1 and D8 are resolved.

### Open questions

Resolved. Residual items belong to other decisions: agent-pool VPC exit → D1;
Yjs egress / NAT-less JWKS path → D8.

### Governance note

ARCC was not queried (the `search_arcc` MCP server was unavailable this session);
standard security practices applied. The de-VPC change reduces network exposure
(fewer ENIs, Lambdas leave private subnets) and does not weaken the API Gateway
Cognito authorizer, which remains the auth enforcement point.

## D6 — Production DynamoDB capacity mode

**Status:** Open

### Summary

The DynamoDB module sets `billing_mode = PROVISIONED` in prod and
`PAY_PER_REQUEST` otherwise. Provisioned capacity bills hourly even when idle,
which contradicts the scale-to-zero goal.

### Motivation

A quick, low-risk cost win if prod traffic does not justify provisioned
capacity.

### Detailed design

Flip the prod tables (including the new graph table) to `PAY_PER_REQUEST`, or
keep provisioned only where steady throughput is demonstrated.

### Alternatives considered

Keep provisioned with autoscaling for tables with predictable load.

### Breaking changes

None functional; cost and throughput-limit characteristics change.

### Open questions

Does any prod deployment have steady enough traffic to justify provisioned
capacity? The new graph table is created as `PAY_PER_REQUEST` to match the
non-prod convention pending this decision.

## D7 — Tenancy partitioning carried over from Gremlin PartitionStrategy

**Status:** Open

### Summary

The REST Lambdas wrap traversals in a Gremlin `PartitionStrategy` keyed on
`_partition` (env `GREMLIN_PARTITION`) for tenant isolation; the MCP server
does not apply it. How should this isolation be represented in DynamoDB?

### Motivation

The migration must not silently drop a tenancy boundary that a deployment
relies on.

### Detailed design

If isolation is required, fold the partition value into the `scopeId` prefix
(e.g. `TENANT#<p>#SPRINT#<id>`) so it is enforced by the key, not a filter.

### Alternatives considered

Drop it if the sample is single-tenant (the MCP server already ignores it,
suggesting it may be vestigial).

### Breaking changes

If a deployment depends on `GREMLIN_PARTITION` isolation, dropping it would
merge tenants.

### Open questions

Is `_partition` actually used in any real deployment, or is it dead config?
The MCP server ignoring it is a strong hint it is not load-bearing.

## D8 — Yjs collaboration server (deferred)

**Status:** Deferred

### Summary

The Yjs Fargate service is the last always-on compute and the sole reason the
internal ALB and the VPC survive. Replatforming it would reach a near-zero idle
floor.

### Motivation

Explicitly deferred by the team for a later, separate decision. Recorded here
so it is not forgotten.

### Detailed design

Out of scope for this work. Options include a serverless WebSocket CRDT relay
or folding it into the existing API Gateway WebSocket.

### Alternatives considered

Leave as-is (one small Fargate task + ~$16/mo ALB + minimal VPC).

### Breaking changes

To be assessed when picked up.

### Open questions

Deferred in full.
