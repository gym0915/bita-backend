-- [INPUT]: 使用 AI 任务表与账号表。
-- [OUTPUT]: 创建提示词调用表。将新任务的默认尝试次数调整为 2。
-- [POS]: 按任务尝试保存用量。按用户和模型检索近期记录。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE "public"."prompt_invocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"job_type" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"provider_request_id" text,
	"status" text NOT NULL,
	"error_code" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"reasoning_tokens" integer,
	"total_tokens" integer,
	"latency_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_invocations_attempt_number_check" CHECK ("prompt_invocations"."attempt_number" >= 1),
	CONSTRAINT "prompt_invocations_status_check" CHECK ("prompt_invocations"."status" IN ('succeeded', 'failed')),
	CONSTRAINT "prompt_invocations_input_tokens_check" CHECK ("prompt_invocations"."input_tokens" >= 0),
	CONSTRAINT "prompt_invocations_output_tokens_check" CHECK ("prompt_invocations"."output_tokens" >= 0),
	CONSTRAINT "prompt_invocations_reasoning_tokens_check" CHECK ("prompt_invocations"."reasoning_tokens" >= 0),
	CONSTRAINT "prompt_invocations_total_tokens_check" CHECK ("prompt_invocations"."total_tokens" >= 0),
	CONSTRAINT "prompt_invocations_latency_ms_check" CHECK ("prompt_invocations"."latency_ms" >= 0)
);
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ALTER COLUMN "max_attempts" SET DEFAULT 2;
--> statement-breakpoint
ALTER TABLE "public"."prompt_invocations" ADD CONSTRAINT "prompt_invocations_job_id_ai_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."prompt_invocations" ADD CONSTRAINT "prompt_invocations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "prompt_invocations_job_attempt_idx" ON "public"."prompt_invocations" USING btree ("job_id","attempt_number");
--> statement-breakpoint
CREATE INDEX "prompt_invocations_user_created_idx" ON "public"."prompt_invocations" USING btree ("user_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "prompt_invocations_model_created_idx" ON "public"."prompt_invocations" USING btree ("model","created_at" DESC NULLS LAST);
--> statement-breakpoint
COMMENT ON TABLE "public"."prompt_invocations" IS '每次食谱生成尝试的模型调用和用量记录';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."id" IS '提示词调用记录的唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."job_id" IS '触发本次调用的 AI 任务 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."user_id" IS '任务所属账号 ID，用于按账号统计用量';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."job_type" IS '触发调用的任务类型，例如 recipe_generate';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."attempt_number" IS '任务的尝试序号，从 1 开始';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."provider" IS '生成器服务商标识，例如 deepseek 或 mock';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."model" IS '本次调用使用的模型名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."prompt_version" IS '本次调用使用的提示词版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."provider_request_id" IS '模型服务商返回的请求追踪 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."status" IS '本次模型调用及结果校验的状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."error_code" IS '调用失败时的脱敏错误码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."input_tokens" IS '服务商报告的输入 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."output_tokens" IS '服务商报告的输出 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."reasoning_tokens" IS '服务商在输出用量中报告的推理 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."total_tokens" IS '服务商报告的总 Token 数';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."latency_ms" IS '本次调用的端到端耗时，单位为毫秒';
--> statement-breakpoint
COMMENT ON COLUMN "public"."prompt_invocations"."created_at" IS '用量记录创建时间，用于按时段统计';
