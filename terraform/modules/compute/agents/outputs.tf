# Image tag (hash) for the deployed AgentCore image. The ECS pool image shared
# this tag before Phase E removed it; the tag still keys the AgentCore build.
output "agent_image_tag" {
  description = "Image tag (hash) for the deployed AgentCore image"
  value       = local.agents_image_tag
}

# Full image URI for the deployed AgentCore image. Retained under this name so the
# yjs-server build-serialization dependency (build_after) keeps working after the
# ECS pool image was removed — both docker builds still contend for the builder.
output "agent_image_uri" {
  description = "Full image URI with tag for the deployed AgentCore image"
  value       = module.agentcore_docker_build.image_uri
}

# ---------------------------------------------------------------------------
# AgentCore Runtime image. aws_bedrockagentcore_agent_runtime (agentcore.tf)
# sets container_configuration.container_uri = this image URI.
# ---------------------------------------------------------------------------
output "agentcore_image_uri" {
  description = "Full ARM64 AgentCore image URI with tag (the agent runtime container_uri)"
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