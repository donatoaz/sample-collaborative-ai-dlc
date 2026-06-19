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

**Status:** Open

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

### Open questions

Confirm against current AgentCore docs/limits: async invoke support, max
session duration, and behaviour when a session is invoked while a prior
invocation on the same `runtimeSessionId` is still running.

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

**Status:** Open

### Summary

Removing Neptune lets the CRUD Lambdas leave the VPC and lets the NAT gateways
be removed (~$32-64/mo). The surviving VPC tenant is the Yjs Fargate task,
whose only outbound needs are CloudWatch Logs and Cognito JWKS. Logs is solved
with an interface VPC endpoint; Cognito JWKS is a public HTTPS endpoint, not an
interface-endpoint service.

### Motivation

This is the networking cost win, but it must not break JWT verification in the
Yjs server.

### Detailed design

De-VPC the Lambdas that were in the VPC only for Neptune; add an interface
endpoint for CloudWatch Logs; validate the Yjs task can still fetch the Cognito
JWKS without NAT before removing it.

### Alternatives considered

Keep one NAT gateway solely for the Yjs task's JWKS fetch (cheaper than today's
two in prod, but not zero). Or cache/proxy the JWKS.

### Breaking changes

If JWKS becomes unreachable, Yjs JWT verification fails. Must be validated
first.

### Open questions

Confirm the Yjs task's exact outbound dependencies and a NAT-less path for
JWKS. This is the one gotcha that gates Phase 5.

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
