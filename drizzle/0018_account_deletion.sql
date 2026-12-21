CREATE TABLE "account_deletion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'cleaning_data' NOT NULL,
	"apple_revoke_status" text NOT NULL,
	"status_token_hash" text NOT NULL,
	"status_token_expires_at" timestamp with time zone NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error_code" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_deletion_jobs_status_check" CHECK ("account_deletion_jobs"."status" IN ('cleaning_data', 'completed', 'failed')),
	CONSTRAINT "account_deletion_jobs_revoke_check" CHECK ("account_deletion_jobs"."apple_revoke_status" IN ('not_applicable', 'succeeded', 'skipped_mock')),
	CONSTRAINT "account_deletion_jobs_attempt_count_check" CHECK ("account_deletion_jobs"."attempt_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "account_deletion_jobs" ADD CONSTRAINT "account_deletion_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_deletion_jobs_user_id_idx" ON "account_deletion_jobs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "account_deletion_jobs_pending_idx" ON "account_deletion_jobs" USING btree ("next_attempt_at") WHERE "account_deletion_jobs"."status" = 'cleaning_data';
--> statement-breakpoint
COMMENT ON TABLE account_deletion_jobs IS '账号注销清理任务与脱敏审计记录';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.id IS '注销任务主键（返回给客户端查询进度）';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.user_id IS '目标注销账号（每账号最多一条注销任务）';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.provider IS '注销时的登录方式：apple 或 dev_password';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.status IS '清理状态：cleaning_data / completed / failed';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.apple_revoke_status IS 'Apple 令牌撤销结果：not_applicable / succeeded / skipped_mock';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.status_token_hash IS '短期只读进度查询凭证的 SHA-256 摘要（有效期 15 分钟）';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.status_token_expires_at IS '进度查询凭证过期时间';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.attempt_count IS '清理已尝试次数';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.next_attempt_at IS '下次可认领任务的时间，清理期间表示租约到期时间';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.last_error_code IS '最近一次失败固定错误码（不含敏感信息）';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.requested_at IS '用户发起注销时间';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.completed_at IS '全部数据与对象存储物理清理完成时间';
--> statement-breakpoint
COMMENT ON COLUMN account_deletion_jobs.updated_at IS '更新时间';
