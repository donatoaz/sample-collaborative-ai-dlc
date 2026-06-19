locals {
  billing_mode   = var.environment == "prod" ? "PROVISIONED" : "PAY_PER_REQUEST"
  read_capacity  = var.environment == "prod" ? 5 : null
  write_capacity = var.environment == "prod" ? 5 : null
}

resource "aws_dynamodb_table" "sessions" {
  name           = "${var.project_name}-sessions-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "sessionId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "sessionId"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "notifications" {
  name           = "${var.project_name}-notifications-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "userId"
  range_key      = "timestamp"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "timestamp"
    type = "N"
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "agent_questions" {
  name           = "${var.project_name}-agent-questions-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "questionId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "questionId"
    type = "S"
  }

  attribute {
    name = "agentTaskId"
    type = "S"
  }

  global_secondary_index {
    name            = "AgentTaskIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "agentTaskId"
      key_type       = "HASH"
    }
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "yjs_documents" {
  name           = "${var.project_name}-yjs-documents-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "documentId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "documentId"
    type = "S"
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "connections" {
  name           = "${var.project_name}-connections-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "connectionId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "connectionId"
    type = "S"
  }

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "documentId"
    type = "S"
  }

  global_secondary_index {
    name            = "UserIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "userId"
      key_type       = "HASH"
    }
  }

  global_secondary_index {
    name            = "DocumentIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "documentId"
      key_type       = "HASH"
    }
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  tags = var.tags
}


resource "aws_dynamodb_table" "agent_outputs" {
  name           = "${var.project_name}-agent-outputs-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "executionId"
  range_key      = "agentType"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "executionId"
    type = "S"
  }

  attribute {
    name = "agentType"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "graph" {
  name           = "${var.project_name}-graph-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "scopeId"
  range_key      = "sortKey"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "scopeId"
    type = "S"
  }

  attribute {
    name = "sortKey"
    type = "S"
  }

  attribute {
    name = "nodeKey"
    type = "S"
  }

  attribute {
    name = "gsiLabel"
    type = "S"
  }

  attribute {
    name = "gsiId"
    type = "S"
  }

  global_secondary_index {
    name            = "NodeByIdIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "nodeKey"
      key_type       = "HASH"
    }
  }

  global_secondary_index {
    name            = "NodeByLabelIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "gsiLabel"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "gsiId"
      key_type       = "RANGE"
    }
  }

  tags = var.tags
}

resource "aws_dynamodb_table" "agent_pool" {
  name           = "${var.project_name}-agent-pool-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "workerId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "workerId"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "StatusIndex"
    projection_type = "ALL"
    read_capacity   = local.read_capacity
    write_capacity  = local.write_capacity

    key_schema {
      attribute_name = "status"
      key_type       = "HASH"
    }
  }

  tags = var.tags
}

# Per-sprint dispatch lock for the AgentCore path (Phase C of the ECS ->
# AgentCore migration, see docs/concepts/agent-compute-migration.md). The
# agent-dispatcher lambda does a conditional write keyed by sprintId before
# InvokeAgentRuntime, so at most one agent dispatches per sprint at a time. The
# `ttl` attribute self-heals a missed release: once it expires the lock is
# treated as stale and can be taken over. Release is the agent's responsibility
# (clears the item on completion) — a later-phase wiring point.
resource "aws_dynamodb_table" "agent_locks" {
  name           = "${var.project_name}-agent-locks-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "sprintId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "sprintId"
    type = "S"
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  tags = var.tags
}

# Discussions feature: one table, three record kinds —
# assist locks (`assist:{discussionId}`), creation guards
# (`create:{sprintId}:{entityType}:{entityId}`), and stateful message guards
# (`msg:{discussionId}:{messageId}`, pending|complete). All access is via
# conditional writes with in-condition expiry checks — lazy TTL deletion is
# never trusted.
resource "aws_dynamodb_table" "discussion_locks" {
  name           = "${var.project_name}-discussion-locks-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "lockId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "lockId"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  tags = var.tags
}

# Per-user composite read cursors: {lastReadAt,
# lastReadMessageId, sprintId}. High-churn per-user KV — wrong shape for the
# graph.
resource "aws_dynamodb_table" "discussion_read_state" {
  name           = "${var.project_name}-discussion-read-state-${var.environment}"
  billing_mode   = local.billing_mode
  hash_key       = "userId"
  range_key      = "discussionId"
  read_capacity  = local.read_capacity
  write_capacity = local.write_capacity

  attribute {
    name = "userId"
    type = "S"
  }

  attribute {
    name = "discussionId"
    type = "S"
  }

  tags = var.tags
}
