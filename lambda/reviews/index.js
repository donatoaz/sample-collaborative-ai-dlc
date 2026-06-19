const { randomUUID } = require('crypto');
const { buildResponse } = require('./shared/response');
const { listNodes, getNode, addNode, updateNode, addEdge } = require('./shared/graph-ddb');

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

// NOTE (known design constraint, tracked): the review verdict is sprint-wide —
// exactly one active Review per Sprint — so a single `status` aggregates quality
// across ALL repos in a multi-repo sprint. Per-repo verdicts ("infra PASSED, ui
// FAILED") cannot be expressed in the machine status; the human-readable per-repo
// breakdown lives in `full_review` (see pool-worker.js buildFullReviewPrompt).
// Splitting the model into per-repo Review nodes is deferred.
const { VALID_REVIEW_STATUSES: VALID_STATUSES } = require('./shared/review-statuses');

const mapReview = (n) => ({
  id: n.id || '',
  status: n.status || 'PENDING',
  comments: n.comments || '',
  blindReview: n.blind_review || null,
  blindStatus: n.blind_status || 'PENDING',
  blindRiskScore: n.blind_risk_score || n.risk_score || null,
  blindRiskReasoning: n.blind_risk_reasoning || n.risk_reasoning || '',
  fullReview: n.full_review || null,
  fullStatus: n.full_status || 'PENDING',
  fullRiskScore: n.full_risk_score || n.risk_score || null,
  fullRiskReasoning: n.full_risk_reasoning || n.risk_reasoning || '',
  stale: n.stale === 'true',
  staleAt: n.stale_at || null,
  sprintId: n.sprint_id || '',
});

exports.handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const { httpMethod, pathParameters, body } = event;
    const { sprintId } = pathParameters || {};

    switch (httpMethod) {
      case 'GET': {
        // Return the active (non-stale) review. If all are stale, return the most
        // recent one. List order is not guaranteed, so sort by stale_at desc. The
        // active review has no stale_at, so coalesce to '' keeps it in the list;
        // it is selected by the .find() below regardless.
        const allReviews = await listNodes({ sprintId, label: 'Review' });
        allReviews.sort((a, b) => String(b.stale_at || '').localeCompare(String(a.stale_at || '')));
        if (allReviews.length === 0) return res(200, null);
        const activeReview = allReviews.find((n) => n.stale !== 'true');
        // All stale: return the most recent. With desc sort on stale_at the newest
        // is at index 0.
        return res(200, mapReview(activeReview || allReviews[0]));
      }

      case 'POST': {
        // Only block if a non-stale review already exists
        const existing = await listNodes({ sprintId, label: 'Review' });
        const activeCount = existing.filter((n) => n.stale !== 'true').length;
        if (activeCount > 0) return res(409, { error: 'Review already exists for this sprint' });

        const data = JSON.parse(body || '{}');
        const id = randomUUID();

        await addNode({
          scope: { sprintId },
          label: 'Review',
          id,
          properties: {
            status: 'PENDING',
            comments: data.comments || '',
            sprint_id: sprintId,
          },
        });
        await addEdge({
          scope: { sprintId },
          edgeLabel: 'HAS_REVIEW',
          from: { label: 'Sprint', id: sprintId },
          to: { label: 'Review', id },
        });

        return res(201, { id, status: 'PENDING', comments: data.comments || '', sprintId });
      }

      case 'PUT': {
        const raw = JSON.parse(body);

        const reviews = await listNodes({ sprintId, label: 'Review' });
        const review = reviews.find((n) => n.stale !== 'true');
        if (!review) return res(404, { error: 'Review not found' });

        const reviewId = review.id;

        // Agent-written fields are system-write-only (set by review agents via MCP tools).
        // Users may update status (human verdict), comments, and edges.
        const isSystemCaller = event.requestContext?.authorizer?.claims?.sub === 'system';
        const SYSTEM_FIELDS = [
          'blindReview',
          'fullReview',
          'blindStatus',
          'blindRiskScore',
          'blindRiskReasoning',
          'fullStatus',
          'fullRiskScore',
          'fullRiskReasoning',
        ];
        const data = isSystemCaller
          ? raw
          : Object.fromEntries(Object.entries(raw).filter(([k]) => !SYSTEM_FIELDS.includes(k)));

        const props = {};
        if (data.status) {
          if (!VALID_STATUSES.includes(data.status)) return res(400, { error: 'Invalid status' });
          props.status = data.status;
        }
        if (data.comments !== undefined) props.comments = data.comments;
        if (data.blindReview !== undefined) props.blind_review = data.blindReview;
        if (data.blindStatus) {
          if (!VALID_STATUSES.includes(data.blindStatus))
            return res(400, { error: 'Invalid blind status' });
          props.blind_status = data.blindStatus;
        }
        if (data.blindRiskScore !== undefined) props.blind_risk_score = data.blindRiskScore;
        if (data.blindRiskReasoning !== undefined)
          props.blind_risk_reasoning = data.blindRiskReasoning;
        if (data.fullReview !== undefined) props.full_review = data.fullReview;
        if (data.fullStatus) {
          if (!VALID_STATUSES.includes(data.fullStatus))
            return res(400, { error: 'Invalid full status' });
          props.full_status = data.fullStatus;
        }
        if (data.fullRiskScore !== undefined) props.full_risk_score = data.fullRiskScore;
        if (data.fullRiskReasoning !== undefined)
          props.full_risk_reasoning = data.fullRiskReasoning;

        if (Object.keys(props).length > 0) {
          await updateNode({ label: 'Review', id: reviewId, properties: props });
        }

        // Add REVIEWS edges to code files
        if (data.codeFileIds) {
          for (const cfId of data.codeFileIds) {
            await addEdge({
              scope: { sprintId },
              edgeLabel: 'REVIEWS',
              from: { label: 'Review', id: reviewId },
              to: { label: 'CodeFile', id: cfId },
            });
          }
        }
        // Add VALIDATES edges to requirements/stories
        if (data.requirementIds) {
          for (const rId of data.requirementIds) {
            await addEdge({
              scope: { sprintId },
              edgeLabel: 'VALIDATES',
              from: { label: 'Review', id: reviewId },
              to: { label: 'Requirement', id: rId },
            });
          }
        }
        if (data.userStoryIds) {
          for (const usId of data.userStoryIds) {
            await addEdge({
              scope: { sprintId },
              edgeLabel: 'VALIDATES',
              from: { label: 'Review', id: reviewId },
              to: { label: 'UserStory', id: usId },
            });
          }
        }

        const updated = await getNode({ label: 'Review', id: reviewId });
        return res(200, mapReview(updated));
      }

      default:
        return res(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return res(500, { error: 'Internal server error' });
  }
};
