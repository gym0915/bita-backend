-- [INPUT]: 使用迁移基线中的 users 表。
-- [OUTPUT]: 创建 AI 任务表、食谱表及其约束、索引和中文注释。
-- [POS]: 为任务写入与食谱持久化建立 public 数据结构。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md

CREATE TABLE "ai_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"job_type" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"client_request_id" uuid NOT NULL,
	"retry_of_job_id" uuid,
	"input_payload" jsonb NOT NULL,
	"result_recipe_id" uuid,
	"error_code" text,
	"error_message" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_jobs_status_check" CHECK ("ai_jobs"."status" IN ('queued', 'processing', 'succeeded', 'failed')),
	CONSTRAINT "ai_jobs_attempt_count_check" CHECK ("ai_jobs"."attempt_count" >= 0),
	CONSTRAINT "ai_jobs_max_attempts_check" CHECK ("ai_jobs"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "recipes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source_job_id" uuid,
	"title" text NOT NULL,
	"source_text" text,
	"schema_version" text DEFAULT 'v26' NOT NULL,
	"content_json" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipes_revision_check" CHECK ("recipes"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_retry_of_job_id_ai_jobs_id_fk" FOREIGN KEY ("retry_of_job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_result_recipe_id_recipes_id_fk" FOREIGN KEY ("result_recipe_id") REFERENCES "public"."recipes"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_source_job_id_ai_jobs_id_fk" FOREIGN KEY ("source_job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "ai_jobs_user_type_request_idx" ON "ai_jobs" USING btree ("user_id","job_type","client_request_id");
--> statement-breakpoint
CREATE INDEX "ai_jobs_user_created_idx" ON "ai_jobs" USING btree ("user_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "ai_jobs_user_status_idx" ON "ai_jobs" USING btree ("user_id","status");
--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_source_job_id_idx" ON "recipes" USING btree ("source_job_id") WHERE "recipes"."source_job_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "recipes_user_updated_idx" ON "recipes" USING btree ("user_id","updated_at" DESC NULLS LAST);
--> statement-breakpoint
COMMENT ON TABLE "ai_jobs" IS '后台 AI 任务，保存输入、执行状态、重试链和食谱结果';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."id" IS '任务唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."user_id" IS '任务所属的内部账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."job_type" IS '任务类型，当前为 recipe_generate';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."status" IS '任务状态：queued 排队中、processing 处理中、succeeded 已成功、failed 已失败';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."client_request_id" IS '客户端生成的幂等请求 UUID';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."retry_of_job_id" IS '手动重试所关联的原失败任务 ID，首次提交为空';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."input_payload" IS '任务输入 JSON，保存原始入谱文本及必要元信息';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."result_recipe_id" IS '任务成功后关联的食谱 ID';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."error_code" IS '任务终态失败时的机器可读错误码';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."error_message" IS '任务终态失败时面向客户端的提示';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."attempt_count" IS 'Worker 已领取任务的次数';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."max_attempts" IS '允许的总尝试次数，包含首次执行和重试';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."started_at" IS '最近一次进入处理状态的时间';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."completed_at" IS '进入成功或失败终态的时间';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."created_at" IS '任务创建时间';
--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."updated_at" IS '任务最后更新时间';
--> statement-breakpoint
COMMENT ON TABLE "recipes" IS '食谱最小表，保存结构化食谱及同步所需的版本与时间';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."id" IS '跨端复用的食谱唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."user_id" IS '食谱所属的内部账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."source_job_id" IS '生成食谱的来源任务 ID，手动建谱时为空';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."title" IS '食谱标题，取自结构化内容的 name 字段';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."source_text" IS '原始入谱文本，手动建谱时可为空';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."schema_version" IS '结构化食谱的契约版本，当前为 v26';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."content_json" IS '通过 V26 契约校验的结构化食谱 JSON';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."revision" IS '用于多端同步冲突检测的版本号';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."deleted_at" IS '软删除时间，空值表示未删除';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."created_at" IS '食谱创建时间';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."updated_at" IS '食谱最后更新时间';
--> statement-breakpoint
COMMENT ON INDEX "ai_jobs_user_type_request_idx" IS '每个账号在同一任务类型下只接受一次相同请求编号';
--> statement-breakpoint
COMMENT ON INDEX "ai_jobs_user_created_idx" IS '按账号和创建时间倒序查询任务';
--> statement-breakpoint
COMMENT ON INDEX "ai_jobs_user_status_idx" IS '按账号和状态查询任务';
--> statement-breakpoint
COMMENT ON INDEX "recipes_source_job_id_idx" IS '每个非空来源任务 ID 最多生成一条食谱';
--> statement-breakpoint
COMMENT ON INDEX "recipes_user_updated_idx" IS '按账号和更新时间倒序查询食谱';
