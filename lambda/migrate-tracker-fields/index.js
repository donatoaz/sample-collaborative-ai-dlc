// Bulk admin path for the tracker provider abstraction migration (issue
// #194). Walks every Project + Sprint in the graph store. The per-project flow
// that users hit through the ProjectSettings UI lives in lambda/projects under
// POST /projects/{projectId}/migrate-tracker — this lambda is the operator
// counterpart for "migrate everything in one shot, no UI needed."
//
// Invoked directly via `aws lambda invoke`.
//
// Invocation:
//
//   # Dry-run first to preview
//   aws lambda invoke \
//     --function-name $(terraform output -raw migrate_tracker_fields_lambda_name) \
//     --payload '{"dryRun":true}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Apply
//   aws lambda invoke \
//     --function-name $(terraform output -raw migrate_tracker_fields_lambda_name) \
//     --payload '{}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
// Idempotent (re-running is a no-op once everything is on the new shape).
// Stays deployed indefinitely — we have no control over OSS users' upgrade
// timelines, so the migration tool is permanent.

import { runTrackerMigration } from '../shared/tracker-migration.js';

export const handler = async (event = {}) => {
  const dryRun = event?.dryRun === true;
  const result = await runTrackerMigration({ dryRun });
  console.log('migration result:', JSON.stringify(result));
  return result;
};
