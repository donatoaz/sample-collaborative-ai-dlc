import { buildResponse } from '../shared/response.js';
import {
  getNode,
  getNeighbors,
  addNode,
  addEdge,
  updateEdge,
  dropEdge,
} from '../shared/graph-ddb.js';

// Multi-tenant partitioning (the Gremlin PartitionStrategy / GREMLIN_PARTITION)
// is deferred — the DynamoDB graph store does not replicate it. See the graph
// migration open-decisions doc (D7).

const VALID_ROLES = ['owner', 'admin', 'member'];

export const handler = async (event) => {
  const response = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  try {
    const { httpMethod, pathParameters, body } = event;
    const { projectId, userId: targetUserId } = pathParameters || {};
    const requestingUserId = event.requestContext?.authorizer?.claims?.sub;

    if (!requestingUserId) return response(401, { error: 'Unauthorized' });

    // Fetch all HAS_MEMBER edges for the project once. Project --HAS_MEMBER--> User
    // is a project-scoped edge carrying the member's `role` property; the edge's
    // toId is the userId. Mirrors the Gremlin Project.outE('HAS_MEMBER').inV().
    const getMemberEdges = async () => {
      const { edges } = await getNeighbors({
        label: 'Project',
        id: projectId,
        direction: 'out',
        edgeLabel: 'HAS_MEMBER',
      });
      return edges;
    };

    // Helper: get the requesting user's role on this project (null if not a member)
    const getRequestingUserRole = async () => {
      const edges = await getMemberEdges();
      const edge = edges.find((e) => e.toId === requestingUserId);
      return edge ? edge.role || null : null;
    };

    // Permission check: owner or admin can manage members
    const canManageMembers = (role) => role === 'owner' || role === 'admin';

    switch (httpMethod) {
      case 'GET': {
        // Any project member can list members
        const role = await getRequestingUserRole();
        if (!role) return response(403, { error: 'Access denied' });

        const { nodes, edges } = await getNeighbors({
          label: 'Project',
          id: projectId,
          direction: 'out',
          edgeLabel: 'HAS_MEMBER',
        });

        // Index the resolved User neighbour nodes by id, then join each
        // HAS_MEMBER edge (which carries the role) to its target User.
        const usersById = new Map(nodes.map((n) => [n.id, n]));
        const members = edges.map((edge) => {
          const user = usersById.get(edge.toId);
          return {
            userId: edge.toId,
            email: user?.email || '',
            role: edge.role || 'member',
          };
        });
        return response(200, members);
      }

      case 'POST': {
        // Owners and admins can add members
        const role = await getRequestingUserRole();
        if (!canManageMembers(role)) {
          return response(403, { error: 'Only project owners and admins can add members' });
        }
        const data = JSON.parse(body);
        if (!data.userId) {
          return response(400, { error: 'userId is required' });
        }

        // Validate role
        const newRole = data.role || 'member';
        if (!VALID_ROLES.includes(newRole)) {
          return response(400, {
            error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}`,
          });
        }

        // Only owners can assign the owner role
        if (newRole === 'owner' && role !== 'owner') {
          return response(403, { error: 'Only owners can assign the owner role' });
        }

        // Admins cannot assign admin or owner roles - they can only add members
        if (role === 'admin' && newRole !== 'member') {
          return response(403, { error: 'Admins can only add members, not admins or owners' });
        }

        // Check if user is already a member
        const edges = await getMemberEdges();
        const alreadyMember = edges.some((e) => e.toId === data.userId);
        if (alreadyMember) {
          return response(409, { error: 'User is already a member of this project' });
        }

        const userExists = await getNode({ label: 'User', id: data.userId });
        if (!userExists) {
          await addNode({
            scope: { projectId },
            label: 'User',
            id: data.userId,
            properties: { email: data.email || '' },
          });
        }
        await addEdge({
          scope: { projectId },
          edgeLabel: 'HAS_MEMBER',
          from: { label: 'Project', id: projectId },
          to: { label: 'User', id: data.userId },
          properties: { role: newRole },
        });
        return response(201, { projectId, userId: data.userId, role: newRole });
      }

      case 'PUT': {
        // Owners and admins can change roles (with restrictions)
        const role = await getRequestingUserRole();
        if (!canManageMembers(role)) {
          return response(403, { error: 'Only project owners and admins can change member roles' });
        }

        const data = JSON.parse(body);
        const newRole = data.role;

        // Validate role
        if (!newRole || !VALID_ROLES.includes(newRole)) {
          return response(400, {
            error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}`,
          });
        }

        // Only owners can assign/change to owner role
        if (newRole === 'owner' && role !== 'owner') {
          return response(403, { error: 'Only owners can assign the owner role' });
        }

        // Admins cannot promote to admin or owner
        if (role === 'admin' && newRole !== 'member') {
          return response(403, { error: 'Admins can only set members to the member role' });
        }

        const edges = await getMemberEdges();

        // Admins cannot change the role of owners or other admins
        if (role === 'admin') {
          const targetEdge = edges.find((e) => e.toId === targetUserId);
          const targetRole = targetEdge?.role || 'member';
          if (targetRole === 'owner' || targetRole === 'admin') {
            return response(403, {
              error: 'Admins cannot change the role of owners or other admins',
            });
          }
        }

        // Prevent removing the last owner
        if (newRole !== 'owner') {
          const targetIsOwner = edges.some((e) => e.toId === targetUserId && e.role === 'owner');
          if (targetIsOwner) {
            const ownerCount = edges.filter((e) => e.role === 'owner').length;
            if (ownerCount <= 1) {
              return response(400, {
                error: 'Cannot demote the last owner. Transfer ownership first.',
              });
            }
          }
        }

        await updateEdge({
          scope: { projectId },
          edgeLabel: 'HAS_MEMBER',
          from: { label: 'Project', id: projectId },
          to: { label: 'User', id: targetUserId },
          properties: { role: newRole },
        });
        return response(200, { projectId, userId: targetUserId, role: newRole });
      }

      case 'DELETE': {
        // Owners and admins can remove members (with restrictions)
        const role = await getRequestingUserRole();
        if (!canManageMembers(role)) {
          return response(403, { error: 'Only project owners and admins can remove members' });
        }

        const edges = await getMemberEdges();

        // Admins cannot remove owners or other admins
        if (role === 'admin') {
          const targetEdge = edges.find((e) => e.toId === targetUserId);
          const targetRole = targetEdge?.role || 'member';
          if (targetRole === 'owner' || targetRole === 'admin') {
            return response(403, { error: 'Admins cannot remove owners or other admins' });
          }
        }

        // Prevent removing the last owner
        const targetIsOwner = edges.some((e) => e.toId === targetUserId && e.role === 'owner');
        if (targetIsOwner) {
          const ownerCount = edges.filter((e) => e.role === 'owner').length;
          if (ownerCount <= 1) {
            return response(400, {
              error: 'Cannot remove the last owner. Transfer ownership first.',
            });
          }
        }

        await dropEdge({
          scope: { projectId },
          edgeLabel: 'HAS_MEMBER',
          from: { label: 'Project', id: projectId },
          to: { label: 'User', id: targetUserId },
        });
        return response(204, null);
      }

      default:
        return response(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    console.error('Error:', err);
    return response(500, { error: 'Internal server error' });
  }
};
