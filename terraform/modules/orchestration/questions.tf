# SQS Queue for Agent Question Answers
resource "aws_sqs_queue" "agent_answers" {
  name                       = "${var.project_name}-agent-answers-${var.environment}"
  visibility_timeout_seconds = 30
  message_retention_seconds  = 86400
  sqs_managed_sse_enabled    = true

  tags = var.tags
}

# Lambda Execution Role for Answer Lambda
resource "aws_iam_role" "answer_lambda" {
  name = "${var.project_name}-answer-lambda-${var.environment}"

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

resource "aws_iam_role_policy" "answer_lambda" {
  name = "answer-lambda-policy"
  role = aws_iam_role.answer_lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = var.agent_questions_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"]
        Resource = [var.graph_table_arn, "${var.graph_table_arn}/index/*"]
      },
      # states:SendTaskSuccess / SendTaskFailure must use Resource = "*" per AWS IAM service
      # authorization reference — these actions do not support resource-level permissions
      # (the target task token is opaque). Scoping is achieved via the execution context:
      # only this Lambda (triggered by our SQS answer queue) can obtain a valid task token.
      {
        Effect   = "Allow"
        Action   = ["states:SendTaskSuccess", "states:SendTaskFailure"]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:${local.partition}:logs:*:*:*"
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.agent_answers.arn
      },
      # AgentCore resume (Phase C): when AGENT_DISPATCH_MODE=agentcore, this
      # lambda async-invokes the dispatcher to resume the sprint's AgentCore
      # session after an answer is recorded. Scoped to the dispatcher function.
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = module.agent_dispatcher_lambda.lambda_function_arn
      }
    ]
  })
}

# Answer Question Lambda
module "answer_question_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "~> 8.0"

  function_name = "${var.project_name}-answer-question-${var.environment}"
  handler       = "answer-question.handler"
  runtime       = "nodejs24.x"

  source_path = [
    {
      path = "${path.module}/../../../lambda/answer-question"
    },
    {
      path          = "${path.module}/../../../lambda/shared"
      prefix_in_zip = "shared"
    }
  ]

  create_role = false
  lambda_role = aws_iam_role.answer_lambda.arn

  environment_variables = {
    QUESTIONS_TABLE = var.agent_questions_table_name
    GRAPH_TABLE     = var.graph_table_name
    # AgentCore resume trigger (Phase C). Default mode 'ecs' makes the resume
    # invoke a no-op (the pool worker resumes by polling), so behavior is
    # unchanged until the flag is flipped.
    AGENT_DISPATCH_MODE          = var.agent_dispatch_mode
    AGENT_DISPATCHER_LAMBDA_NAME = module.agent_dispatcher_lambda.lambda_function_name
  }

  tags = var.tags
}

# SQS trigger for answer Lambda
resource "aws_lambda_event_source_mapping" "answer_queue" {
  event_source_arn = aws_sqs_queue.agent_answers.arn
  function_name    = module.answer_question_lambda.lambda_function_arn
  batch_size       = 1
}
