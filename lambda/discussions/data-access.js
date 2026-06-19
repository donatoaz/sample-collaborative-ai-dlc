// lambda/discussions — data-access layer. graph-ddb graph reads/writes and the
// DynamoDB locks / read-state access. No HTTP shapes here; callers pass plain
// args and receive graph nodes or mapped DTOs.

import { randomUUID } from 'node:crypto';
import { PutCommand, UpdateCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { getNode, getNeighbors, addNode, updateNode, addEdge } from '../shared/graph-ddb.js';
import { ddb, locksTable, readStateTable } from './clients.js';
import { ANCHOR_LABELS, MESSAGE_GUARD_COMPLETE_SECONDS } from './constants.js';
import { mapDiscussion, nowSeconds, isConditionalCheckFailed } from './mappers.js';

// ─── Read cursors (DynamoDB) ───

export const upsertReadCursor = async (
  userId,
  discussionId,
  sprintId,
  lastReadAt,
  lastReadMessageId,
) => {
  if (!readStateTable()) return;
  await ddb.send(
    new PutCommand({
      TableName: readStateTable(),
      Item: { userId, discussionId, sprintId, lastReadAt, lastReadMessageId },
    }),
  );
};

export const fetchReadCursors = async (userId, sprintId) => {
  if (!readStateTable()) return new Map();
  const result = await ddb.send(
    new QueryCommand({
      TableName: readStateTable(),
      KeyConditionExpression: 'userId = :uid',
      FilterExpression: 'sprintId = :sid',
      ExpressionAttributeValues: { ':uid': userId, ':sid': sprintId },
    }),
  );
  return new Map((result.Items || []).map((item) => [item.discussionId, item]));
};

// ─── Authorization graph lookup ───

// Resolve the project a sprint belongs to (Project -HAS_SPRINT-> Sprint). The
// Sprint is a project-scoped node, so the reverse HAS_SPRINT edge lives in the
// Sprint's (PROJECT#) partition; getNeighbors resolves it directly.
export const fetchProjectIdForSprint = async (sprintId) => {
  const { nodes } = await getNeighbors({
    label: 'Sprint',
    id: sprintId,
    direction: 'in',
    edgeLabel: 'HAS_SPRINT',
  });
  return nodes.find((n) => n.label === 'Project')?.id ?? null;
};

// ─── Discussion / anchor graph reads ───

// All discussion messages of a thread, oldest-first by (created_at, id).
const messagesOf = async (discussionId) => {
  const { nodes } = await getNeighbors({
    label: 'Discussion',
    id: discussionId,
    direction: 'out',
    edgeLabel: 'HAS_MESSAGE',
  });
  return nodes
    .filter((n) => n.label === 'DiscussionMessage')
    .sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
};

// Find the (oldest) Discussion anchored to an entity for a given entity_type,
// with its computed message count. Walks the anchor's incoming DISCUSSES edges.
export const findDiscussionByAnchor = async (anchorLabel, entityId, entityType) => {
  const { nodes } = await getNeighbors({
    label: anchorLabel,
    id: entityId,
    direction: 'in',
    edgeLabel: 'DISCUSSES',
  });
  const matches = nodes
    .filter((n) => n.label === 'Discussion' && n.entity_type === entityType)
    .sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  const discussion = matches[0];
  if (!discussion) return null;
  const messageCount = (await messagesOf(discussion.id)).length;
  return mapDiscussion(discussion, messageCount);
};

export const anchorExistsInSprint = async (sprintId, entityType, entityId) => {
  if (entityType === 'sprint' || entityType === 'inception') return entityId === sprintId;
  const edge = entityType === 'review' ? 'HAS_REVIEW' : 'CONTAINS';
  const anchorLabel = ANCHOR_LABELS[entityType];
  const { nodes } = await getNeighbors({
    label: 'Sprint',
    id: sprintId,
    direction: 'out',
    edgeLabel: edge,
  });
  return nodes.some((n) => n.label === anchorLabel && n.id === entityId);
};

export const fetchAnchorTitle = async (anchorLabel, entityId) => {
  const node = await getNode({ label: anchorLabel, id: entityId });
  if (!node) return '';
  return node.title || node.name || '';
};

export const createDiscussionVertex = async ({
  id,
  sprintId,
  entityType,
  entityId,
  entityTitle,
  createdAt,
  sub,
  displayName,
}) => {
  const anchorLabel = ANCHOR_LABELS[entityType];

  // Discussion node (sprint-scoped) + HAS_DISCUSSION (Sprint->Discussion) +
  // DISCUSSES (Discussion->anchor) edges.
  await addNode({
    scope: { sprintId },
    label: 'Discussion',
    id,
    properties: {
      entity_type: entityType,
      entity_id: entityId,
      entity_title: entityTitle,
      sprint_id: sprintId,
      status: 'open',
      created_at: createdAt,
      created_by: sub,
      created_by_name: displayName,
      last_message_at: createdAt,
    },
  });
  await addEdge({
    scope: { sprintId },
    edgeLabel: 'HAS_DISCUSSION',
    from: { label: 'Sprint', id: sprintId },
    to: { label: 'Discussion', id },
  });
  await addEdge({
    scope: { sprintId },
    edgeLabel: 'DISCUSSES',
    from: { label: 'Discussion', id },
    to: { label: anchorLabel, id: entityId },
  });

  // `discussion_started` TimelineEvent on first creation (sprint-scoped).
  const teId = randomUUID();
  await addNode({
    scope: { sprintId },
    label: 'TimelineEvent',
    id: teId,
    properties: {
      type: 'discussion_started',
      title: `Discussion started on ${entityType}`,
      detail: entityTitle || '',
      user_id: sub,
      user_name: displayName,
      timestamp: createdAt,
      sprint_id: sprintId,
      question_id: '',
    },
  });
  await addEdge({
    scope: { sprintId },
    edgeLabel: 'HAS_TIMELINE_EVENT',
    from: { label: 'Sprint', id: sprintId },
    to: { label: 'TimelineEvent', id: teId },
  });
};

export const fetchDiscussionInSprint = async (sprintId, discussionId) => {
  const node = await getNode({ label: 'Discussion', id: discussionId });
  if (!node || node.sprint_id !== sprintId) return null;
  return node;
};

// ─── Message graph reads/writes ───

export const fetchMessageInDiscussion = async (discussionId, messageId) => {
  const messages = await messagesOf(discussionId);
  return messages.find((m) => m.id === messageId) ?? null;
};

// All messages of a discussion (oldest-first). Exposed for list/search handlers.
export const fetchMessagesInDiscussion = async (discussionId) => messagesOf(discussionId);

export const createMessageVertex = async ({ discussionId, sprintId, message }) => {
  // DiscussionMessage node (sprint-scoped) + HAS_MESSAGE (Discussion->Message).
  await addNode({
    scope: { sprintId },
    label: 'DiscussionMessage',
    id: message.id,
    properties: {
      content: message.content,
      author_id: message.authorId,
      author_name: message.authorName,
      author_type: 'user',
      mentions: JSON.stringify(message.mentions),
      created_at: message.createdAt,
      updated_at: message.updatedAt,
      discussion_id: discussionId,
      sprint_id: sprintId,
    },
  });
  await addEdge({
    scope: { sprintId },
    edgeLabel: 'HAS_MESSAGE',
    from: { label: 'Discussion', id: discussionId },
    to: { label: 'DiscussionMessage', id: message.id },
  });

  // Bump the parent thread's last_message_at (in-place property write).
  await updateNode({
    label: 'Discussion',
    id: discussionId,
    properties: { last_message_at: message.createdAt },
  });
};

// List every Discussion in a sprint together with its messages, oldest-first.
// Returns [{ discussion, messages }] — handlers compute messageCount / unread /
// search matches over these.
export const fetchDiscussionsWithMessages = async (sprintId) => {
  const { nodes } = await getNeighbors({
    label: 'Sprint',
    id: sprintId,
    direction: 'out',
    edgeLabel: 'HAS_DISCUSSION',
  });
  const discussions = nodes.filter((n) => n.label === 'Discussion');
  return Promise.all(
    discussions.map(async (discussion) => ({
      discussion,
      messages: await messagesOf(discussion.id),
    })),
  );
};

// Apply a resolve / reopen transition to a Discussion (in-place property
// writes). On resolve, also records a `discussion_resolved` TimelineEvent.
export const applyDiscussionStatus = async ({
  sprintId,
  discussionId,
  status,
  resolved,
  resolutionSummary,
  outcomeMessageId,
  entityType,
  now,
  sub,
  displayName,
}) => {
  await updateNode({
    label: 'Discussion',
    id: discussionId,
    properties: {
      status,
      resolved_by: resolved ? sub : '',
      resolved_by_name: resolved ? displayName : '',
      resolved_at: resolved ? now : '',
      resolution_summary: resolved ? resolutionSummary : '',
      outcome_message_id: resolved ? outcomeMessageId : '',
    },
  });

  if (resolved) {
    const teId = randomUUID();
    await addNode({
      scope: { sprintId },
      label: 'TimelineEvent',
      id: teId,
      properties: {
        type: 'discussion_resolved',
        title: `Discussion resolved on ${entityType}`,
        detail: resolutionSummary,
        user_id: sub,
        user_name: displayName,
        timestamp: now,
        sprint_id: sprintId,
        question_id: '',
      },
    });
    await addEdge({
      scope: { sprintId },
      edgeLabel: 'HAS_TIMELINE_EVENT',
      from: { label: 'Sprint', id: sprintId },
      to: { label: 'TimelineEvent', id: teId },
    });
  }
};

// Redact a message: REPLACE the content (purge), stamp the audit fields, bump
// updated_at, and record a `message_redacted` TimelineEvent.
export const redactMessageVertex = async ({
  sprintId,
  messageId,
  replacement,
  now,
  sub,
  displayName,
}) => {
  await updateNode({
    label: 'DiscussionMessage',
    id: messageId,
    properties: {
      content: replacement,
      redacted: 'true',
      redacted_by: sub,
      redacted_by_name: displayName,
      redacted_at: now,
      updated_at: now,
    },
  });

  const teId = randomUUID();
  await addNode({
    scope: { sprintId },
    label: 'TimelineEvent',
    id: teId,
    properties: {
      type: 'message_redacted',
      title: 'Discussion message redacted',
      detail: '',
      user_id: sub,
      user_name: displayName,
      timestamp: now,
      sprint_id: sprintId,
      question_id: '',
    },
  });
  await addEdge({
    scope: { sprintId },
    edgeLabel: 'HAS_TIMELINE_EVENT',
    from: { label: 'Sprint', id: sprintId },
    to: { label: 'TimelineEvent', id: teId },
  });
};

export const fetchProjectMemberIds = async (projectId) => {
  const { nodes } = await getNeighbors({
    label: 'Project',
    id: projectId,
    direction: 'out',
    edgeLabel: 'HAS_MEMBER',
  });
  return nodes.filter((n) => n.label === 'User').map((n) => n.id);
};

// ─── Message guard completion (DynamoDB) ───

export const completeGuard = async (guardKey, ownerToken) => {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: locksTable(),
        Key: { lockId: guardKey },
        UpdateExpression: 'SET guardState = :complete, expiresAt = :exp',
        ConditionExpression: 'ownerToken = :token',
        ExpressionAttributeValues: {
          ':complete': 'complete',
          ':exp': nowSeconds() + MESSAGE_GUARD_COMPLETE_SECONDS,
          ':token': ownerToken,
        },
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      // A takeover stole the guard mid-write — provably impossible for a live
      // winner (pending window > lambda timeout), so just log; the new owner
      // finishes the transition.
      console.warn(`Guard ${guardKey}: ownerToken mismatch on complete-transition (takeover?)`);
      return;
    }
    throw err;
  }
};
