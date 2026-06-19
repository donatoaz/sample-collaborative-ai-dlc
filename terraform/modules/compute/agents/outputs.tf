output "ecr_repository_url" {
  description = "ECR repository URL for agent images"
  value       = aws_ecr_repository.agents.repository_url
}

output "agent_task_definition_arn" {
  description = "ARN of the unified Agent task definition"
  value       = aws_ecs_task_definition.agent.arn
}

# Family ARN without revision (e.g. arn:...:task-definition/<family>) — used as the base
# for an IAM Resource pattern like "<family_arn>:*" so ecs:RunTask can be scoped to any
# revision of this specific task-definition family without breaking on every revision bump.
output "agent_task_definition_family_arn" {
  description = "ARN of the Agent task definition without the revision suffix (for IAM scoping to family:*)"
  value       = aws_ecs_task_definition.agent.arn_without_revision
}

output "agent_security_group_id" {
  description = "Security group ID for agent tasks"
  value       = aws_security_group.agents.id
}

output "agent_task_role_arn" {
  description = "ARN of the agent task IAM role"
  value       = aws_iam_role.agent_task.arn
}

output "agent_execution_role_arn" {
  description = "ARN of the agent execution IAM role"
  value       = aws_iam_role.agent_execution.arn
}

output "ecr_repository_name" {
  description = "ECR repository name for agent images"
  value       = aws_ecr_repository.agents.name
}

output "ecr_repository_arn" {
  description = "ECR repository ARN for agent images (used to scope ecr:* IAM permissions)"
  value       = aws_ecr_repository.agents.arn
}

output "agent_image_uri" {
  description = "Full image URI with tag for the deployed agent image"
  value       = module.agents_docker_build.image_uri
}

output "agent_image_tag" {
  description = "Image tag (hash) for the deployed agent image"
  value       = local.agents_image_tag
}

# ---------------------------------------------------------------------------
# AgentCore Runtime image (Phase B). Phase D's aws_bedrockagentcore_agent_runtime
# sets container_configuration.container_uri = this image URI.
# ---------------------------------------------------------------------------
output "agentcore_image_uri" {
  description = "Full ARM64 AgentCore image URI with tag (for the Phase D agent runtime container_uri)"
  value       = module.agentcore_docker_build.image_uri
}

output "agentcore_ecr_repository_url" {
  description = "ECR repository URL for the AgentCore image"
  value       = aws_ecr_repository.agentcore.repository_url
}

output "agentcore_ecr_repository_name" {
  description = "ECR repository name for the AgentCore image"
  value       = aws_ecr_repository.agentcore.name
}

output "agentcore_ecr_repository_arn" {
  description = "ECR repository ARN for the AgentCore image (used to scope ecr:* IAM permissions in Phase D)"
  value       = aws_ecr_repository.agentcore.arn
}

# ---------------------------------------------------------------------------
# AgentCore Runtime (Phase D). The runtime ARN is the single source of truth
# for the dispatcher's AGENT_RUNTIME_ARN env + InvokeAgentRuntime IAM (wired
# through terraform/main.tf into the orchestration module).
# ---------------------------------------------------------------------------
output "agent_runtime_arn" {
  description = "ARN of the AgentCore agent runtime (dispatcher InvokeAgentRuntime target)"
  value       = aws_bedrockagentcore_agent_runtime.agent.agent_runtime_arn
}

output "agent_runtime_id" {
  description = "ID of the AgentCore agent runtime"
  value       = aws_bedrockagentcore_agent_runtime.agent.agent_runtime_id
}

output "agent_runtime_version" {
  description = "Version of the AgentCore agent runtime"
  value       = aws_bedrockagentcore_agent_runtime.agent.agent_runtime_version
}

output "agentcore_execution_role_arn" {
  description = "ARN of the AgentCore runtime execution IAM role (mirrors the ECS task role, minus ECS Exec)"
  value       = aws_iam_role.agentcore_execution.arn
}

output "agentcore_workload_identity_arn" {
  description = "Workload identity ARN issued for the AgentCore runtime"
  value       = aws_bedrockagentcore_agent_runtime.agent.workload_identity_details[0].workload_identity_arn
}