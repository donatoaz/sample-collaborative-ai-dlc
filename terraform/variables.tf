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

# --- AgentCore dispatch layer (Phase C of the ECS -> AgentCore migration) ---

variable "agent_dispatch_mode" {
  description = "Agent dispatch mode: 'ecs' (warm pool, default) keeps the existing path byte-for-byte; 'agentcore' routes new jobs through the FIFO queue + dispatcher + AgentCore runtime."
  type        = string
  default     = "ecs"

  validation {
    condition     = contains(["ecs", "agentcore"], var.agent_dispatch_mode)
    error_message = "agent_dispatch_mode must be 'ecs' or 'agentcore'."
  }
}

# NOTE: the root agent_runtime_arn variable (Phase C) was retired in Phase D.
# The runtime ARN is now sourced directly from the agents module output
# (module.agents.agent_runtime_arn) — a single source of truth — and passed into
# the orchestration module. The orchestration module still keeps its own
# agent_runtime_arn input variable (defaulting to "") so it stays usable in
# isolation, but the root no longer surfaces it as a tunable input.
