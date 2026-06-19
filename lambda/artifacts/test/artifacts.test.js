import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

const NOW = new Date('2026-01-01T00:00:00.000Z');
const ARTIFACTS_BUCKET = 'artifacts-test';

// Graph access goes through ../shared/graph-ddb.js, mocked with the in-memory
// adjacency-list fake (see test/graph-ddb-fake.js) so these tests no longer need
// the Gremlin testcontainer. The S3 side is orthogonal to the graph and is
// mocked with aws-sdk-client-mock. vi.hoisted makes the fake instance available
// inside the hoisted vi.mock factory.
const graph = vi.hoisted(() => ({ instance: null }));

vi.mock('../../shared/graph-ddb.js', async () => {
  const { createGraphFake } = await import('../../../test/graph-ddb-fake.js');
  graph.instance = createGraphFake();
  return graph.instance.module;
});

const s3Mock = mockClient(S3Client);

let handler;

beforeAll(async () => {
  ({ handler } = await import('../index.js'));
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  graph.instance.reset();
  s3Mock.reset();
  s3Mock.on(PutObjectCommand).resolves({});
  s3Mock.on(DeleteObjectCommand).resolves({});
  vi.stubEnv('ARTIFACTS_BUCKET', ARTIFACTS_BUCKET);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Seed a Project node in the graph fake (the artifacts lambda doesn't create it).
// The Project is project-scoped, mirroring the old gremlin seeding.
const seedProject = () => {
  const projectId = randomUUID();
  graph.instance.seedNode(`PROJECT#${projectId}`, 'Project', projectId, { name: 'TestProject' });
  return projectId;
};

const createArtifact = async (projectId, body = { type: 'spec' }) => {
  const res = await handler({
    httpMethod: 'POST',
    pathParameters: { projectId },
    body: JSON.stringify(body),
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body);
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /projects/:projectId/artifacts', () => {
  it('creates an artifact wired to the project', async () => {
    const projectId = seedProject();
    const created = await createArtifact(projectId, { type: 'spec' });
    expect(created).toEqual({
      id: expect.any(String),
      type: 'spec',
      contentS3Key: `${projectId}/${created.id}`,
      stale: false,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });

    // The HAS_ARTIFACT edge anchors it to the project — a follow-up list returns it.
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId },
    });
    const list = JSON.parse(fetched.body);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(created.id);
  });

  it('uploads content to S3 when provided', async () => {
    const projectId = seedProject();
    const created = await createArtifact(projectId, { type: 'spec', content: 'hello' });

    expect(s3Mock).toHaveReceivedCommandWith(PutObjectCommand, {
      Bucket: ARTIFACTS_BUCKET,
      Key: `${projectId}/${created.id}`,
      Body: 'hello',
    });
  });

  it('skips the S3 upload when no content is provided', async () => {
    const projectId = seedProject();
    await createArtifact(projectId, { type: 'spec' });
    expect(s3Mock).not.toHaveReceivedCommand(PutObjectCommand);
  });
});

describe('GET /projects/:projectId/artifacts', () => {
  it('lists artifacts for a project', async () => {
    const projectId = seedProject();
    await createArtifact(projectId, { type: 'spec' });
    await createArtifact(projectId, { type: 'design' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId },
    });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body);
    expect(list).toHaveLength(2);
    expect(list.map((a) => a.type).sort()).toEqual(['design', 'spec']);
  });

  it('does not return artifacts belonging to a different project', async () => {
    const projectId = seedProject();
    const otherProjectId = seedProject();
    await createArtifact(otherProjectId, { type: 'spec' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId },
    });
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('returns a single artifact by id', async () => {
    const projectId = seedProject();
    const { id } = await createArtifact(projectId, { type: 'spec' });

    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId, artifactId: id },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ id, type: 'spec' });
  });

  it('returns 404 for a non-existent artifact', async () => {
    const projectId = seedProject();
    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId, artifactId: 'nonexistent' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /projects/:projectId/artifacts/:artifactId', () => {
  it('updates the timestamp and returns the id', async () => {
    const projectId = seedProject();
    const { id } = await createArtifact(projectId, { type: 'spec' });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId, artifactId: id },
      body: JSON.stringify({}),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ id });
  });

  it('overwrites the stored S3 object when content is provided', async () => {
    const projectId = seedProject();
    const { id, contentS3Key } = await createArtifact(projectId, { type: 'spec' });
    s3Mock.reset();
    s3Mock.on(PutObjectCommand).resolves({});

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId, artifactId: id },
      body: JSON.stringify({ content: 'updated' }),
    });
    expect(res.statusCode).toBe(200);
    expect(s3Mock).toHaveReceivedCommandWith(PutObjectCommand, {
      Bucket: ARTIFACTS_BUCKET,
      Key: contentS3Key,
      Body: 'updated',
    });
  });

  it('returns 404 for a non-existent artifact', async () => {
    const projectId = seedProject();
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId, artifactId: 'nonexistent' },
      body: JSON.stringify({ content: 'x' }),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('DELETE /projects/:projectId/artifacts/:artifactId', () => {
  it('deletes the artifact, its S3 object, and returns 204', async () => {
    const projectId = seedProject();
    const { id, contentS3Key } = await createArtifact(projectId, { type: 'spec' });

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId, artifactId: id },
    });
    expect(res.statusCode).toBe(204);
    expect(s3Mock).toHaveReceivedCommandWith(DeleteObjectCommand, {
      Bucket: ARTIFACTS_BUCKET,
      Key: contentS3Key,
    });

    // The node and its HAS_ARTIFACT edge are gone — list comes back empty.
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId },
    });
    expect(JSON.parse(fetched.body)).toEqual([]);
  });
});

describe('method routing', () => {
  it('returns 405 for an unsupported method', async () => {
    const res = await handler({ httpMethod: 'PATCH', pathParameters: {} });
    expect(res.statusCode).toBe(405);
    expect(JSON.parse(res.body)).toEqual({ error: 'Method not allowed' });
  });
});
