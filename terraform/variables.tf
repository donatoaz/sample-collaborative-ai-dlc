variable "aws_region" {
  description = "AWS region"
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Project name"
  type        = string
  default     = "collaborative-ai-dlc"
}

variable "environment" {
  description = "Environment (dev/prod)"
  type        = string
  default     = "dev"
}

variable "bedrock_model" {
  description = "Bedrock inference profile ID for the primary model. E.g. us.anthropic.claude-sonnet-4-6"
  type        = string
  default     = "us.anthropic.claude-sonnet-4-6"
}

variable "git_author_name" {
  description = "Git author name used by agents for commits they create"
  type        = string
  default     = "AI-DLC Agent"
}

variable "git_author_email" {
  description = "Git author email used by agents for commits they create"
  type        = string
  default     = "ai-dlc@example.com"
}

# --- AgentCore dispatch layer ---
#
# The ECS warm pool was decommissioned in Phase E, so 'agentcore' is now the only
# dispatch mode. The variable is retained because the answer-question lambda still
# gates its resume trigger on AGENT_DISPATCH_MODE (=='agentcore').
variable "agent_dispatch_mode" {
  description = "Agent dispatch mode. Only 'agentcore' is supported now (the ECS warm pool was removed in Phase E)."
  type        = string
  default     = "agentcore"

  validation {
    condition     = var.agent_dispatch_mode == "agentcore"
    error_message = "agent_dispatch_mode must be 'agentcore' (the ECS warm pool was removed)."
  }
}

# NOTE: the root agent_runtime_arn variable (Phase C) was retired in Phase D.
# The runtime ARN is now sourced directly from the agents module output
# (module.agents.agent_runtime_arn) — a single source of truth — and passed into
# the orchestration module. The orchestration module still keeps its own
# agent_runtime_arn input variable (defaulting to "") so it stays usable in
# isolation, but the root no longer surfaces it as a tunable input.
