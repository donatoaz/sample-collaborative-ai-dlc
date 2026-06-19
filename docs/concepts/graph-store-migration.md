# Graph Store Migration: Neptune to DynamoDB

This document describes the migration of the AI-DLC graph store from Amazon
Neptune (a managed graph database queried with Gremlin) to Amazon DynamoDB
modelled as an adjacency list. It fixes the key schema, the access-pattern
mapping, and the phased rollout so the change can be implemented and reviewed
against a single contract. See [Architecture](architecture.md) for how the
graph fits into the wider platform.

## Motivation

The graph holds the AI-DLC work breakdown: requirements break into user
stories, which break into tasks, which are implemented by code files and
validated by reviews — all linked so every artifact traces back to intent.
This is a small, shallow, per-sprint DAG, not a billion-node graph.

Neptune is the wrong tool for it on two counts:

- **It is always-on.** A `db.t3.medium` cluster bills around the clock
  regardless of whether any agent is running. For a workload that is idle most
  of the time this is pure waste, and it is the same "pay 24/7 for sporadic
  use" pattern being removed from the compute tier.
- **Its capability is unused.** Every query issued against Neptune today is a
  point lookup, a label-filtered list, a single-hop neighbour fetch, a
  whole-sprint subgraph load, or a write. There is not a single
  variable-length, recursive, shortest-path, or pattern-matching traversal in
  the codebase. The two operations that look graph-shaped
  (`get_dependency_chain`, `get_unblocked_tasks`) are already implemented as
  several single-hop fetches stitched together with application code. Neptune
  is being used as a key-value store with edges.

DynamoDB removes the idle cost (on-demand billing scales to zero), keeps the
data in a store the platform already operates, and — because the graph is
reached only through a fixed query surface — maps cleanly onto an adjacency
list without losing any expressed capability.

## Current state

The graph is reached through two code paths, both speaking Gremlin over a
SigV4-signed WebSocket to Neptune:

- The **MCP graph server** (`lambda/agents-ecs/mcp-server-graph`), which
  exposes a fixed catalogue of tools to the agent CLIs.
- The **REST Lambdas** (`lambda/tasks`, `lambda/sprints`, `lambda/projects`,
  `lambda/sprint-graph`, and others), which serve the frontend.

```mermaid
flowchart TB
  subgraph before["Before"]
    AGENT["Agent CLIs"] --> MCP["MCP graph server"]
    UI["Frontend"] --> REST["REST Lambdas"]
    MCP --> NEP[("Amazon Neptune\nalways-on cluster")]
    REST --> NEP
  end
  subgraph after["After"]
    AGENT2["Agent CLIs"] --> MCP2["MCP graph server"]
    UI2["Frontend"] --> REST2["REST Lambdas"]
    MCP2 --> GC["graph-ddb client"]
    REST2 --> GC
    GC --> DDB[("DynamoDB\ngraph table\non-demand")]
  end
```

Because both consumers need the same data, the replacement must be a shared
store both can query — not an in-process cache inside any single runtime.

## Node and edge model

Node labels (from the MCP server whitelist):

`Project`, `Sprint`, `Requirement`, `UserStory`, `Task`, `CodeFile`, `Review`,
`Question`, `GeneralInfo`, `PullRequest`, `PRGroup`, `AgentRun`, plus `User`
and `TimelineEvent` (created by REST Lambdas, outside the MCP whitelist), plus
the project-owned `Repository`, `TrackerBinding`, and `Artifact` nodes (all
project-scoped, created by REST Lambdas outside the MCP whitelist), plus the
sprint-scoped `Discussion` and `DiscussionMessage` nodes (entity-anchored team
chat, created by the `discussions` Lambda; absorbed from upstream).

Edge labels: `HAS_SPRINT`, `CONTAINS`, `HAS_REVIEW`, `HAS_PR`, `HAS_PR_GROUP`,
`GROUPS`, `BREAKS_INTO`, `IMPLEMENTED_BY`, `REVIEWS`, `VALIDATES`, `INFLUENCES`,
`CARRIED_FROM`, `DEPENDS_ON`, `RELATES_TO`, `HAS_AGENT_RUN`, plus `HAS_MEMBER`
(Project to User) and `HAS_TIMELINE_EVENT` (Sprint to TimelineEvent), plus the
project-scoped `HAS_REPO` (Project to Repository), `HAS_TRACKER` (Project to
TrackerBinding), and `HAS_ARTIFACT` (Project to Artifact), plus the
sprint-scoped `HAS_DISCUSSION` (Sprint to Discussion), `DISCUSSES` (Discussion
to its anchored entity — Sprint|Question|Requirement|UserStory|Task|Review|
GeneralInfo), and `HAS_MESSAGE` (Discussion to DiscussionMessage).

Every artifact is anchored to a **scope**: sprint-contained artifacts carry a
`sprint_id`; project-level nodes (`Sprint`, `User`, repos) and the `Project`
node itself are anchored to a `project_id`. Queries never roam beyond one
project's sprint tree.

## Target design: DynamoDB adjacency list

A single table, partitioned by **scope**, holding both node items and edge
items, with two global secondary indexes. Resource name follows the repo
convention: `${project_name}-graph-${environment}`.

### Primary key

| Attribute      | Type | Value                                                                                     |
| -------------- | ---- | ----------------------------------------------------------------------------------------- |
| `scopeId` (PK) | S    | `SPRINT#<sprintId>` for sprint-scoped data; `PROJECT#<projectId>` for project-scoped data |
| `sortKey` (SK) | S    | see item shapes below                                                                     |

Scope assignment:

- **Sprint-scoped** (`scopeId = SPRINT#<sprint_id>`): `Requirement`,
  `UserStory`, `Task`, `CodeFile`, `Review`, `Question`, `GeneralInfo`,
  `PullRequest`, `PRGroup`, `AgentRun`, `TimelineEvent`, `Discussion`,
  `DiscussionMessage`, and every edge whose semantics are internal to a sprint
  (`CONTAINS`, `BREAKS_INTO`, `IMPLEMENTED_BY`, `DEPENDS_ON`, `REVIEWS`,
  `VALIDATES`, `INFLUENCES`, `RELATES_TO`, `HAS_REVIEW`, `HAS_PR`,
  `HAS_PR_GROUP`, `GROUPS`, `HAS_AGENT_RUN`, `HAS_TIMELINE_EVENT`,
  `HAS_DISCUSSION`, `DISCUSSES`, `HAS_MESSAGE`).
- **Project-scoped** (`scopeId = PROJECT#<project_id>`): `Project`, `Sprint`,
  `User`, `Repository`, `TrackerBinding`, `Artifact`, and the cross-cutting
  edges `HAS_SPRINT`, `HAS_MEMBER`, `HAS_REPO`, `HAS_TRACKER`, `HAS_ARTIFACT`,
  `CARRIED_FROM`.

### Item shapes

**Node item**

| Attribute            | Value                                          |
| -------------------- | ---------------------------------------------- |
| `scopeId`            | `SPRINT#<sprintId>` or `PROJECT#<projectId>`   |
| `sortKey`            | `NODE#<label>#<id>`                            |
| `id`, `label`        | the node identity                              |
| `nodeKey` (GSI1 PK)  | `<label>#<id>`                                 |
| `gsiLabel` (GSI2 PK) | `<label>`                                      |
| `gsiId` (GSI2 SK)    | `<id>`                                         |
| ...props             | all node properties stored as plain attributes |

**Edge items** (each edge is written as two items so both endpoints are
queryable by `begins_with`):

| Direction | `scopeId`  | `sortKey`                          |
| --------- | ---------- | ---------------------------------- |
| forward   | edge scope | `EOUT#<fromId>#<edgeLabel>#<toId>` |
| reverse   | edge scope | `EIN#<toId>#<edgeLabel>#<fromId>`  |

Both edge items carry `edgeLabel`, `fromId`, `toId`, `fromLabel`, `toLabel`,
and any edge properties.

### Indexes

- **GSI1 `NodeByIdIndex`** — PK `nodeKey` (`<label>#<id>`), projection ALL.
  Resolves a node by label+id without knowing its scope. Used by `get_node`
  and to discover a node's scope before an edge query.
- **GSI2 `NodeByLabelIndex`** — PK `gsiLabel`, SK `gsiId`, projection ALL.
  Supports `find_nodes(label, property, value)` as a Query by label followed
  by an application-side filter on the property — the same fetch-then-filter
  the code already performs, but bounded to one label instead of a full scan.

### Access-pattern mapping

| Operation                             | Today (Gremlin)                              | DynamoDB                                                                                        |
| ------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `get_node(label, id)`                 | `g.V().has(label,'id',id)`                   | GetItem on GSI1 `nodeKey = <label>#<id>`                                                        |
| `list_nodes(sprintId, label)`         | `Sprint.out(EDGE).hasLabel(label)`           | Query PK `SPRINT#<sprintId>`, SK `begins_with NODE#<label>#`                                    |
| `get_sprint_graph(sprintId)`          | `Sprint.union(out ...).bothE()`              | Query PK `SPRINT#<sprintId>` (nodes = `NODE#`, edges = `EOUT#`) + GSI1 fetch of the Sprint node |
| `get_neighbors(label, id, dir, edge)` | `g.V().has(...).out/in/both(edge)`           | resolve scope via GSI1, then Query SK `begins_with EOUT#<id>#` and/or `EIN#<id>#`               |
| `find_nodes(label, prop, value)`      | `g.V().hasLabel(label).has(prop,value)`      | Query GSI2 PK `<label>`, filter `prop = value` app-side                                         |
| `get_dependency_chain(reqId)`         | four chained single-hops                     | four neighbour Queries (unchanged shape)                                                        |
| `get_unblocked_tasks(sprintId)`       | task list + DEPENDS_ON list                  | two Queries, unblocked set computed app-side (unchanged)                                        |
| project to sprints                    | `Project.out('HAS_SPRINT')`                  | Query PK `PROJECT#<projectId>`, SK `begins_with EOUT#<projectId>#HAS_SPRINT#`                   |
| membership check                      | `Project.out('HAS_MEMBER').has('User',...)`  | GetItem on the `EOUT#<projectId>#HAS_MEMBER#<userId>` item                                      |
| `add_node` / `update_node`            | `addV` / `property`                          | PutItem / UpdateItem on the node item                                                           |
| `add_edge`                            | `addE`                                       | BatchWrite the forward + reverse edge items                                                     |
| `update_edge`                         | `addE`/`property` on an existing edge        | re-put both edge items with merged properties                                                   |
| drop edge                             | `drop()` on an edge                          | DeleteItem on both edge items                                                                   |
| delete node (edges dropped already)   | `drop()` on a vertex                         | DeleteItem on the node item                                                                     |
| delete node with incident edges       | `drop()` on a vertex (implicit edge cleanup) | DeleteItem node item + Query/DeleteItem all `EOUT#<id>#` / `EIN#<id>#` edges in its partition   |

Every read is a single GetItem or a single partition Query. No operation
requires a scan, a cross-partition join, or a multi-hop traversal.

### Behavioral changes from Neptune

Two semantics differ from the Gremlin model and are fixed here so callers can
rely on them.

- **Repositories are per-project owned.** In the old Neptune model a
  `Repository` vertex could be shared across projects, so `HAS_REPO` was
  ref-counted: dropping the edge from one project left the shared vertex (and
  any other project's edge) in place, and the vertex was only deleted once its
  last incident `HAS_REPO` edge went away. The DynamoDB model drops the
  sharing: each project owns its own `Repository` node under
  `PROJECT#<projectId>` (the same applies to the new `TrackerBinding` and
  `Artifact` nodes). There is no ref-counting — deleting a project drops that
  project's own repo/tracker/artifact nodes and their edges directly, and no
  other project is affected because no node is shared.
- **Deleting a node must remove its incident edges.** Gremlin's `drop()` on a
  vertex implicitly removes every edge touching it. DynamoDB has no such
  cascade: node items and edge items are independent rows, so deleting the node
  item alone would orphan its `EOUT#<id>#` and `EIN#<id>#` edge items. The
  client therefore exposes `deleteNodeWithEdges`, which deletes the node item
  and then queries the node's scope partition for all `EOUT#<id>#` and
  `EIN#<id>#` edge items and deletes them too. Because ownership is
  per-project (and per-sprint for sprint-scoped nodes), every one of a node's
  incident edges lives in that node's own scope partition, so the cleanup is
  bounded to a single partition. `deleteNode` is left unchanged for callers
  that have already dropped a node's edges explicitly with `dropEdge`.

## The shared graph client

To avoid duplicating DynamoDB logic across the two module systems in the repo
(ESM REST Lambdas, CommonJS MCP server / ECS code), the adjacency-list logic
lives in **one CommonJS module**, `lambda/shared/graph-ddb.js`, exporting the
operations in the mapping table above. ESM Lambdas import it through the same
esbuild interop already used for `lambda/shared/response.js`; the MCP server,
which ships in a Docker image and cannot see `lambda/shared`, receives a copy
vendored into its image at build time (the build step copies the module
alongside the existing whitelist inlining).

The client takes plain JS objects (DocumentClient style, matching
`submit-question.js`) and hides the key construction so callers work in terms
of nodes, edges, labels, and ids — never raw keys.

## Migration path

The migration is staged so each phase is independently reviewable and the
Neptune cluster is only removed once its replacement is proven.

1. **Phase 1 — additive infrastructure.** Add the graph table, its GSIs,
   outputs, and IAM grants. Neptune stays deployed and authoritative. No code
   reads or writes the new table yet. This phase is safe to apply on its own.
2. **Phase 2 — shared client.** Implement and unit-test `graph-ddb.js` against
   the fixed schema. No production code paths change.
3. **Phase 3 — code cutover.** Rewrite the MCP tools and REST Lambdas to call
   the client. Convert the integration tests from the Gremlin testcontainer to
   DynamoDB mocks. Drop the `gremlin` / `gremlin-aws-sigv4` dependencies and
   the esbuild CommonJS banner they required.
4. **Phase 4 — data migration. No-op (decided).** Clean cutover: there is no
   live graph data to preserve, so no export/backfill is built. New deployments
   start with an empty table and operators re-run inception. See D3 in the
   open-decisions doc for the rationale.
5. **Phase 5 — decommission.** Remove the Neptune module, its endpoint env
   vars and IAM, de-VPC the CRUD Lambdas that were only in the VPC for Neptune,
   and remove the NAT gateways. Tracked separately because it is destructive
   and unlocks the networking savings.

## Backward compatibility

Phases 1 and 2 are purely additive and carry no risk to a running deployment.
The tool and REST interfaces are unchanged across the cutover — only their
query bodies change — so the frontend and the agent rules need no edits. A fork
that has not deployed sees a single coherent DynamoDB-backed store; the only
visible change to an operator is that Neptune (and later the NAT gateways) no
longer appear in the plan.

## Rollback

Phases 1–2 are removed by reverting the additive Terraform and code. Phase 3 is
reverted by restoring the Gremlin code paths (kept in git history) and pointing
back at the still-running Neptune cluster, which is not removed until Phase 5.
Once Phase 5 runs, rollback requires re-provisioning Neptune from the module,
so it should only proceed after the DynamoDB path has been validated in a real
deployment.

## Open questions

Tracked in [Open Decisions](open-decisions.md): `find_nodes` selectivity and
whether a property-specific GSI is warranted, the data-backfill strategy, the
`_partition` tenancy strategy carried over from the Gremlin
`PartitionStrategy`, and the prod DynamoDB provisioned-capacity toggle.
