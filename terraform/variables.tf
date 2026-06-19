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

variable "agent_runtime_arn" {
  description = "Bedrock AgentCore agent runtime ARN for InvokeAgentRuntime. Left empty until Phase D provisions the runtime; the dispatcher and IAM tolerate an empty value so plan/validate/apply work pre-Phase-D."
  type        = string
  default     = ""
}
