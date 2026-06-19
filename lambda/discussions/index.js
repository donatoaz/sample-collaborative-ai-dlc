// lambda/discussions — sprint-scoped discussion threads (router).
//
// Handles realtime scope-token issuance and the discussion REST API:
//   GET  /sprints/{sprintId}/discussions                          list + messageCount + unreadCount
//   POST /sprints/{sprintId}/discussions                          atomic get-or-create (creation guard)
//   GET  /sprints/{sprintId}/discussions/{discussionId}/messages  keyset pagination + change delta
//   POST /sprints/{sprintId}/discussions/{discussionId}/messages  append via stateful message guard
//   PUT  /sprints/{sprintId}/discussions/{discussionId}           resolve / reopen + summary + outcome
//   POST .../messages/{messageId}/redact                          admin/owner moderation
//   PUT  .../discussions/{discussionId}/read                      composite read cursor
//   GET  /sprints/{sprintId}/discussions/search                   bounded sprint-scoped search
//   + per-user mention notifications and author read-cursor auto-advance on append
//
// Durability model (server-first): REST persists to the graph store (source of
// truth), then THIS lambda fans out the full payload over the app WebSocket.
// Yjs is a live-sync optimization handled entirely client-side.
//
// Concurrency model: the graph store does not unique-constrain the `id`
// property, so thread creation and message append are serialized through
// DynamoDB conditional writes in the `discussion-locks` table. Lazy DynamoDB
// TTL is never trusted — every condition that cares about expiry checks
// `expiresAt < :now` explicitly.
//
// The implementation is split across sibling modules for readability:
//   constants.js    — literals + the load-time takeover-safety invariant
//   clients.js      — shared AWS SDK clients
//   mappers.js      — pure helpers and graph-node→DTO mappers
//   data-access.js  — graph-ddb graph + DynamoDB reads/writes
//   services.js     — authorization, WebSocket fan-out, secret resolution
//   handlers.js     — one HTTP handler per route
// This file is just the dispatcher.

import { buildResponse } from '../shared/response.js';
// Importing constants.js asserts the takeover-safety invariant at module load.
import './constants.js';
import {
  issueRealtimeToken,
  listDiscussions,
  getOrCreateDiscussion,
  listMessages,
  postMessage,
  updateDiscussion,
  redactMessage,
  markRead,
  searchDiscussions,
  invokeAssist,
} from './handlers.js';

export const handler = async (event) => {
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const path = event.resource || event.path || '';
    const method = event.httpMethod;

    if (method === 'POST' && path.endsWith('/realtime-token')) {
      return await issueRealtimeToken(event, res);
    }
    if (method === 'GET' && path.endsWith('/discussions/search')) {
      return await searchDiscussions(event, res);
    }
    if (path.endsWith('/discussions')) {
      if (method === 'GET') return await listDiscussions(event, res);
      if (method === 'POST') return await getOrCreateDiscussion(event, res);
    }
    if (path.endsWith('/messages')) {
      if (method === 'GET') return await listMessages(event, res);
      if (method === 'POST') return await postMessage(event, res);
    }
    if (method === 'PUT' && path.endsWith('/read')) {
      return await markRead(event, res);
    }
    if (method === 'POST' && path.endsWith('/redact')) {
      return await redactMessage(event, res);
    }
    if (method === 'POST' && path.endsWith('/assist')) {
      return await invokeAssist(event, res);
    }
    if (method === 'PUT' && path.endsWith('/{discussionId}')) {
      return await updateDiscussion(event, res);
    }

    return res(404, { error: 'Not found' });
  } catch {
    console.error('discussions handler error');
    return res(500, { error: 'Internal server error' });
  }
};
