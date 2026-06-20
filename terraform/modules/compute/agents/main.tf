data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_ecr_authorization_token" "token" {}

terraform {
  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
  }
}

provider "docker" {
  # Support for Podman via DOCKER_HOST environment variable (e.g., unix:///path/to/podman.sock)
  # If DOCKER_HOST is not set, defaults to the standard Docker socket
  registry_auth {
    address  = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.id, data.aws_partition.current.dns_suffix)
    username = data.aws_ecr_authorization_token.token.user_name
    password = data.aws_ecr_authorization_token.token.password
  }
}

# Calculate hash of all source files for change detection
locals {
  agents_source_path = abspath("${path.module}/../../../../lambda")

  # shared/graph-ddb.js is vendored into the MCP server image (see Dockerfile),
  # so it must participate in the image-change hash or edits to the shared graph
  # client would not retrigger a rebuild.
  path_include = ["agents-ecs/**", "shared/mcp-validator.js", "shared/graph-ddb.js"]
  path_exclude = ["**/node_modules/**", "**/.git/**"]

  agents_files_include = setunion([for f in local.path_include : fileset(local.agents_source_path, f)]...)
  agents_files_exclude = setunion([for f in local.path_exclude : fileset(local.agents_source_path, f)]...)
  agents_files         = sort(setsubtract(local.agents_files_include, local.agents_files_exclude))
  agents_files_sha     = sha1(join("", [for f in local.agents_files : filesha1("${local.agents_source_path}/${f}")]))
  agents_image_tag     = substr(local.agents_files_sha, 0, 16)

  # Partition-aware helpers
  partition  = data.aws_partition.current.partition
  dns_suffix = data.aws_partition.current.dns_suffix
}

# ---------------------------------------------------------------------------
# AgentCore Runtime image (the ARM64 agent bundle). The amd64 ECS pool image +
# its ECR repo + task def were removed in Phase E — AgentCore is the only agent
# compute now. The aws_bedrockagentcore_agent_runtime resource (agentcore.tf)
# points its container_uri at module.agentcore_docker_build.image_uri.
# ---------------------------------------------------------------------------
resource "aws_ecr_repository" "agentcore" {
  name                 = "${var.project_name}-agentcore-${var.environment}"
  image_tag_mutability = "MUTABLE"
  force_delete         = var.environment == "dev"

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = var.tags
}

resource "aws_ecr_lifecycle_policy" "agentcore" {
  repository = aws_ecr_repository.agentcore.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep only the last 3 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 3
      }
      action = {
        type = "expire"
      }
    }]
  })
}

# The AgentCore image is built from the SAME lambda/ source tree as the pool
# image (same CLIs, MCP server, drivers, vendored graph-ddb.js), so it shares the
# source hash + image tag. Its content differs only by Dockerfile.agentcore
# (entrypoint + arch), and the docker-build module also keys its image on the
# Dockerfile contents, so an entrypoint change still retriggers a rebuild.
module "agentcore_docker_build" {
  source  = "terraform-aws-modules/lambda/aws//modules/docker-build"
  version = "~> 7.0"

  create_ecr_repo = false
  ecr_repo        = aws_ecr_repository.agentcore.name
  ecr_address     = format("%v.dkr.ecr.%v.%v", data.aws_caller_identity.current.account_id, data.aws_region.current.id, local.dns_suffix)

  use_image_tag    = true
  image_tag        = local.agents_image_tag
  source_path      = local.agents_source_path
  docker_file_path = "${local.agents_source_path}/agents-ecs/Dockerfile.agentcore"
  # AgentCore requires an ARM64 container (see docs/concepts/agent-compute-migration.md).
  platform = "linux/arm64"
  # Same BuildKit "default" builder rationale as the pool image above.
  builder = "default"

  build_args = {
    IMAGE_TAG = local.agents_image_tag
  }

  triggers = {
    dir_sha = local.agents_files_sha
  }
}

# ---------------------------------------------------------------------------
# Agent Settings — SSM Parameters (managed via Admin UI at runtime)
# ---------------------------------------------------------------------------

# Bedrock bearer token — optional alternative to IAM role auth.
# Created with a placeholder value; updated at runtime via the Admin UI.
resource "aws_ssm_parameter" "bedrock_bearer_token" {
  name        = "/${var.project_name}/${var.environment}/bedrock-bearer-token"
  description = "AWS_BEARER_TOKEN_BEDROCK for Claude Code / OpenCode (leave blank to use IAM role)"
  type        = "SecureString"
  value       = "placeholder"

  lifecycle {
    # Never overwrite a value that was set via the Admin UI
    ignore_changes = [value]
  }

  tags = var.tags
}

# Extra MCP servers — JSON array of additional MCP server definitions.
# Created with an empty array; updated at runtime via the Admin UI.
resource "aws_ssm_parameter" "mcp_servers" {
  name        = "/${var.project_name}/${var.environment}/mcp-servers"
  description = "Additional MCP server definitions for agent sessions (JSON array)"
  type        = "String"
  value       = "[]"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Default agent models by CLI — JSON object managed by the Admin UI at runtime.
resource "aws_ssm_parameter" "cli_models" {
  name        = "/${var.project_name}/${var.environment}/cli-models"
  description = "Default agent model IDs by CLI (JSON object)"
  type        = "String"
  value = jsonencode(merge(
    var.kiro_model != "" ? { kiro = var.kiro_model } : {},
    var.bedrock_model != "" ? {
      opencode = can(regex("^amazon-bedrock/", var.bedrock_model)) ? var.bedrock_model : "amazon-bedrock/${var.bedrock_model}"
    } : {}
  ))

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

# Kiro API key — stored as SecureString; set via Admin UI.
# Created with a placeholder; the driver treats "placeholder" as "not configured".
resource "aws_ssm_parameter" "kiro_api_key" {
  name        = "/${var.project_name}/${var.environment}/kiro-api-key"
  description = "KIRO_API_KEY for Kiro CLI authentication"
  type        = "SecureString"
  value       = "placeholder"

  lifecycle {
    ignore_changes = [value]
  }

  tags = var.tags
}

