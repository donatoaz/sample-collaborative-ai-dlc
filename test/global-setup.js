// Global setup for the vitest run. The graph store is now DynamoDB (mocked via
// aws-sdk-client-mock / the in-memory graph-ddb fake), so there is no longer a
// gremlin-server testcontainer to start — this just plants inert AWS creds so
// `fromNodeProviderChain` does not raise on CI runners that have none.
export async function setup() {
  process.env.AWS_ACCESS_KEY_ID ??= 'test';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
  process.env.AWS_REGION ??= 'us-east-1';
}

export async function teardown() {}
