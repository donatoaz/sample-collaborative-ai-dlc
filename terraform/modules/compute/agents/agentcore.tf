# =============================================================================
# AgentCore Runtime (Bedrock AgentCore — the only agent compute since Phase E of
# the ECS warm pool -> AgentCore migration). See
# docs/concepts/agent-compute-migration.md.
#
# This provisions the aws_bedrockagentcore_agent_runtime resource and its
# execution IAM role. The ECS warm pool (task def, agent_task / agent_execution
# roles, SG, log group, amd64 pool image) was removed in Phase E; the container
# image is the ARM64 AgentCore image (module.agentcore_docker_build.image_uri).
#
# The runtime runs off-VPC (network_mode = PUBLIC) and bills per active session,
# so there is no security group / subnet wiring here (network_mode_config is only
# for VPC mode).
# =============================================================================

# Execution IAM role assumed by the AgentCore runtime while a session is active.
# Grants S3 / DynamoDB (graph + locks + questions/outputs) / SSM / WebSocket /
# lambda-invoke — the agent CLIs authenticate to Bedrock via
# AWS_BEARER_TOKEN_BEDROCK, so this role grants no bedrock:InvokeModel.
#
# Trust principal: the Bedrock AgentCore service principal. AgentCore is in
# Preview; "bedrock-agentcore.amazonaws.com" is the documented principal but
# MUST be confirmed against the service at apply time (a wrong principal fails
# at CreateAgentRuntime, not at plan).
resource "aws_iam_role" "agentcore_execution" {
  name = "${var.project_name}-agentcore-exec-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      # NOTE (Preview): confirm this is the correct AgentCore service principal
      # at apply time.
      Principal = { Service = "bedrock-agentcore.${local.dns_suffix}" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        ArnLike = {
          "aws:SourceArn" = "arn:${local.partition}:bedrock-agentcore:${data.aws_region.current.id}:${data.aws_caller_identity.current.account_id}:*"
        }
      }
    }]
  })

  tags = var.tags
}

# ECR pull for the AgentCore image. Mirrors what the ECS execution role grants
# via the managed AmazonECSTaskExecutionRolePolicy, but expressed explicitly
# (AgentCore has no managed task-execution policy) and scoped to this account's
# registry. GetAuthorizationToken has no resource scoping (service limitation).
resource "aws_iam_role_policy" "agentcore_ecr" {
  name = "agentcore-ecr-pull"
  role = aws_iam_role.agentcore_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer",
        ]
        Resource = aws_ecr_repository.agentcore.arn
      },
    ]
  })
}

# The agent task grants for the AgentCore runtime: S3, DynamoDB (graph + the
# agent-locks dispatch lock + questions/outputs/git-connections), discussion
# assist-lock, SSM settings, lambda-invoke, WebSocket, and AgentCore-managed
# CloudWatch Logs. No ssmmessages:* (ECS Exec is not applicable to AgentCore).
resource "aws_iam_role_policy" "agentcore_task" {
  name = "agentcore-task-policy"
  role = aws_iam_role.agentcore_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
        Resource = [var.artifacts_bucket_arn, "${var.artifacts_bucket_arn}/*", var.code_snapshots_bucket_arn, "${var.code_snapshots_bucket_arn}/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
        Resource = compact([var.agent_questions_table_arn, var.agent_outputs_table_arn, var.git_connections_table_arn, var.connections_table_arn])
      },
      {
        # Assist-lock heartbeat + release for discussion sessions.
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
        Resource = compact([var.discussion_locks_table_arn])
      },
      {
        # Per-sprint dispatch-lock release (Phase E): the agent's terminal
        # completion path (workspace-runner releaseDispatchLock) UpdateItems the
        # agent-locks table to status='released' so the next queued job for the
        # sprint can dispatch. This is the agent-locks table (the dispatcher's
        # lock), distinct from the discussion assist-lock above.
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = compact([var.agent_locks_table_arn])
      },
      {
        Effect = "Allow"
        Action = ["dynamodb:Query"]
        Resource = compact([
          var.connections_table_arn != "" ? "${var.connections_table_arn}/index/*" : ""
        ])
      },
      # Graph store (Neptune -> DynamoDB migration): full adjacency-list CRUD on
      # the graph table and its GSIs.
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:PutItem",
          "dynamodb:BatchWriteItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem",
          "dynamodb:Query"
        ]
        Resource = compact([
          var.graph_table_arn,
          var.graph_table_arn != "" ? "${var.graph_table_arn}/index/*" : ""
        ])
      },
      # CloudWatch Logs: AgentCore writes container stdout to the MANAGED log
      # group /aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT (NOT a custom
      # group), so the runtime must be able to create that group + stream on
      # first invocation. Mirrors the grants on a working managed-runtime role.
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:DescribeLogStreams"]
        Resource = "arn:${local.partition}:logs:${data.aws_region.current.id}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:DescribeLogGroups"]
        Resource = "arn:${local.partition}:logs:${data.aws_region.current.id}:${data.aws_caller_identity.current.account_id}:log-group:*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:${local.partition}:logs:${data.aws_region.current.id}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*"
      },
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = compact([var.submit_question_lambda_arn, var.agents_lambda_arn, var.create_pr_lambda_arn])
      },
      {
        Effect   = "Allow"
        Action   = ["execute-api:ManageConnections"]
        Resource = var.websocket_execution_arn != "" ? "${var.websocket_execution_arn}/*" : "arn:${local.partition}:execute-api:${data.aws_region.current.id}:${data.aws_caller_identity.current.account_id}:*"
      },
      # SSM: read agent settings (bearer token + MCP servers + models) at startup.
      # NOTE: No Bedrock IAM permissions — Claude and OpenCode authenticate
      # exclusively via AWS_BEARER_TOKEN_BEDROCK.
      {
        Effect = "Allow"
        Action = ["ssm:GetParameter", "ssm:GetParameters"]
        Resource = [
          aws_ssm_parameter.bedrock_bearer_token.arn,
          aws_ssm_parameter.mcp_servers.arn,
          aws_ssm_parameter.cli_models.arn,
          aws_ssm_parameter.kiro_api_key.arn,
        ]
      },
    ]
  })
}

# NOTE: no custom aws_cloudwatch_log_group here. AgentCore manages its own log
# group (/aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT) and creates it on
# first invocation using the exec role's logs grants above. A custom group would
# be unused (AgentCore ignores it) and was removed.

# ---------------------------------------------------------------------------
# The AgentCore runtime. container_uri = the Phase B ARM64 image.
#
# Verified against hashicorp/aws v6.51.0 (aws_bedrockagentcore_agent_runtime):
#  - lifecycle_configuration and environment_variables are ATTRIBUTES, not
#    blocks. lifecycle_configuration is a list-of-objects with optional
#    max_lifetime / idle_runtime_session_timeout (seconds); written as a
#    single-element list. environment_variables is map(string).
#  - agent_runtime_artifact / network_configuration / protocol_configuration /
#    filesystem_configuration are nested blocks.
#  - network_mode = "PUBLIC" runs off-VPC (no network_mode_config). This is the
#    point of the migration: it removes the agent from the VPC (and NAT).
# ---------------------------------------------------------------------------
resource "aws_bedrockagentcore_agent_runtime" "agent" {
  # Runtime name must match ^[a-zA-Z][a-zA-Z0-9_]{0,47}$ (no hyphens), so the
  # project/env name parts are underscore-joined rather than hyphenated.
  agent_runtime_name = replace("${var.project_name}_agent_${var.environment}", "-", "_")
  role_arn           = aws_iam_role.agentcore_execution.arn
  description        = "AI-DLC agent runtime (replaces the ECS warm pool); off-VPC, per-session billing."

  agent_runtime_artifact {
    container_configuration {
      container_uri = module.agentcore_docker_build.image_uri
    }
  }

  network_configuration {
    network_mode = "PUBLIC"
  }

  protocol_configuration {
    # Our container implements POST /invocations + GET /ping on 0.0.0.0:8080.
    server_protocol = "HTTP"
  }

  # Managed session storage: persists across invocations of the same
  # runtimeSessionId (the resume substrate; one sprint -> one session -> one
  # workspace). mount_path must live under /mnt with a single subdir level.
  filesystem_configuration {
    session_storage {
      mount_path = "/mnt/workspace"
    }
  }

  # Cap the 8-hour session ceiling explicitly. List-of-objects attribute; the
  # provider requires BOTH fields when the block is present (verified at
  # validate: idle_runtime_session_timeout is required alongside max_lifetime).
  lifecycle_configuration = [{
    max_lifetime                 = var.agentcore_max_lifetime_seconds
    idle_runtime_session_timeout = var.agentcore_idle_timeout_seconds
  }]

  # Same env the ECS task def feeds the pool worker, MINUS the pool-only vars
  # (POOL_MODE / POOL_TABLE / POOL_VERSION), PLUS AGENT_WORKSPACE_DIR pointing at
  # the managed session storage mount. Sourced from the SAME vars/SSM params the
  # task def uses, so the two stay in lockstep.
  environment_variables = {
    GRAPH_TABLE            = var.graph_table_name
    ARTIFACTS_BUCKET       = var.artifacts_bucket_name
    CODE_SNAPSHOTS_BUCKET  = var.code_snapshots_bucket_name
    SUBMIT_QUESTION_LAMBDA = var.submit_question_lambda_name
    AGENT_OUTPUTS_TABLE    = var.agent_outputs_table_name
    GIT_CONNECTIONS_TABLE  = var.git_connections_table_name
    QUESTIONS_TABLE        = var.agent_questions_table_name
    CONNECTIONS_TABLE      = var.connections_table_name
    WEBSOCKET_ENDPOINT     = var.websocket_endpoint
    LOCKS_TABLE            = var.discussion_locks_table_name
    # Per-sprint dispatch lock (agent-locks table) — the agent releases it on
    # terminal completion (workspace-runner releaseDispatchLock). This is NOT the
    # discussion assist-lock (LOCKS_TABLE above); it is the dispatcher's lock.
    AGENT_LOCK_TABLE              = var.agent_locks_table_name
    AGENTS_LAMBDA_NAME            = var.agents_lambda_name
    CREATE_PR_LAMBDA_NAME         = var.create_pr_lambda_name
    AWS_REGION                    = var.aws_region
    KIRO_MODEL                    = var.kiro_model
    BEDROCK_MODEL                 = var.bedrock_model
    ANTHROPIC_MODEL               = var.bedrock_model
    ANTHROPIC_SMALL_FAST_MODEL    = var.bedrock_small_fast_model
    BEDROCK_BEARER_TOKEN_SSM_PATH = aws_ssm_parameter.bedrock_bearer_token.name
    MCP_SERVERS_SSM_PATH          = aws_ssm_parameter.mcp_servers.name
    KIRO_API_KEY_SSM_PATH         = aws_ssm_parameter.kiro_api_key.name
    GIT_AUTHOR_NAME               = var.git_author_name
    GIT_AUTHOR_EMAIL              = var.git_author_email
    # AgentCore-only: the per-session managed-storage workspace mount.
    AGENT_WORKSPACE_DIR = "/mnt/workspace"
  }

  tags = var.tags
}
