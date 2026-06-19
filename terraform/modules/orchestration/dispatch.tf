# =============================================================================
# AgentCore dispatch layer (Phase C of the ECS warm pool -> Bedrock AgentCore
# migration). See docs/concepts/agent-compute-migration.md.
#
# Additive and flagged: nothing here changes the ECS warm-pool path. The agents
# lambda only enqueues to the jobs queue when AGENT_DISPATCH_MODE=agentcore, and
# AGENT_RUNTIME_ARN is empty until Phase D — so this all plans/validates and
# deploys safely ahead of the runtime resource and the cutover.
# =============================================================================

# FIFO jobs queue. MessageGroupId = sprintId serializes dispatch per sprint.
# Content-based dedup is OFF: the producer sets an explicit MessageDeduplicationId
# = executionId (unique per request), which is the correct dedup key (two genuine
# re-triggers with distinct executionIds must both dispatch).
resource "aws_sqs_queue" "agent_jobs" {
  name                        = "${var.project_name}-agent-jobs-${var.environment}.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  # Must be >= the dispatcher's lambda timeout so an in-flight message is not
  # redelivered mid-dispatch.
  visibility_timeout_seconds = 60
  message_retention_seconds  = 86400
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.agent_jobs_dlq.arn
    # A "lock held" deferral comes back as a batchItemFailure and is redelivered
    # many times while a sprint runs; keep this high so legitimate waiting does
    # not bleed jobs to the DLQ. Only persistently failing dispatches land here.
    maxReceiveCount = 50
  })

  tags = var.tags
}

resource "aws_sqs_queue" "agent_jobs_dlq" {
  name                      = "${var.project_name}-agent-jobs-dlq-${var.environment}.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600 # 14 days
  sqs_managed_sse_enabled   = true

  tags = var.tags
}

# Dispatcher lambda execution role.
resource "aws_iam_role" "agent_dispatcher" {
  name = "${var.project_name}-agent-dispatcher-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.${local.dns_suffix}" }
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy" "agent_dispatcher" {
  name = "agent-dispatcher-policy"
  role = aws_iam_role.agent_dispatcher.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Effect   = "Allow"
          Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
          Resource = "arn:${local.partition}:logs:*:*:*"
        },
        # Consume from the FIFO jobs queue (SQS event source mapping).
        {
          Effect   = "Allow"
          Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
          Resource = aws_sqs_queue.agent_jobs.arn
        },
        # Per-sprint dispatch lock: conditional UpdateItem.
        {
          Effect   = "Allow"
          Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"]
          Resource = var.agent_locks_table_arn
        },
      ],
      # bedrock-agentcore:InvokeAgentRuntime — only grantable once the runtime
      # ARN is known (Phase D). Emitted as a wildcard-on-runtime scope when the
      # ARN is supplied; omitted (no grant) while empty so the policy stays
      # least-privilege and plan/validate works pre-Phase-D.
      var.agent_runtime_arn != "" ? [
        {
          Effect   = "Allow"
          Action   = ["bedrock-agentcore:InvokeAgentRuntime"]
          Resource = ["${var.agent_runtime_arn}", "${var.agent_runtime_arn}/*"]
        }
      ] : [],
    )
  })
}

# Agent Dispatcher Lambda (ESM workspace build, like notify/get-agent-output).
module "agent_dispatcher_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-agent-dispatcher-${var.environment}"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  # Dispatch is a quick InvokeAgentRuntime + a conditional write; keep short.
  timeout = 30

  source_path = [
    {
      path = "${path.module}/../../../lambda/agent-dispatcher"
      commands = [
        "cd ${abspath("${path.module}/../../..")} && npm run build -w agent-dispatcher",
        ":zip lambda/agent-dispatcher/.build",
      ]
    }
  ]

  create_role = false
  lambda_role = aws_iam_role.agent_dispatcher.arn

  # Off-VPC: AgentCore data-plane + DynamoDB + SQS are all reachable over the
  # public AWS endpoints, and the dispatcher needs no VPC resources.
  environment_variables = {
    AGENT_LOCK_TABLE       = var.agent_locks_table_name
    AGENT_LOCK_TTL_SECONDS = tostring(var.agent_lock_ttl_seconds)
    # Empty until Phase D wires the AgentCore runtime resource. The lambda
    # tolerates an empty value (it fails the message so SQS retries / DLQs).
    AGENT_RUNTIME_ARN = var.agent_runtime_arn
  }

  tags = var.tags
}

# SQS event source mapping: FIFO, small batch, partial-batch responses so a
# "lock held" deferral only retries the held message(s), not the whole batch.
resource "aws_lambda_event_source_mapping" "agent_jobs" {
  event_source_arn                   = aws_sqs_queue.agent_jobs.arn
  function_name                      = module.agent_dispatcher_lambda.lambda_function_arn
  batch_size                         = 5
  maximum_batching_window_in_seconds = 0
  function_response_types            = ["ReportBatchItemFailures"]
}
