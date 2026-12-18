CREATE TABLE "push_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"target_entity_type" text NOT NULL,
	"target_entity_id" uuid NOT NULL,
	"payload_json" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 4 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error_code" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_outbox_event_type_check" CHECK ("push_outbox"."event_type" IN ('recipe_generate_succeeded', 'meal_analysis_succeeded')),
	CONSTRAINT "push_outbox_target_entity_type_check" CHECK ("push_outbox"."target_entity_type" IN ('recipe', 'meal')),
	CONSTRAINT "push_outbox_status_check" CHECK ("push_outbox"."status" IN ('pending', 'sent', 'skipped', 'failed')),
	CONSTRAINT "push_outbox_attempt_count_check" CHECK ("push_outbox"."attempt_count" >= 0),
	CONSTRAINT "push_outbox_max_attempts_check" CHECK ("push_outbox"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "user_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"installation_id" text NOT NULL,
	"platform" text DEFAULT 'ios' NOT NULL,
	"apns_environment" text NOT NULL,
	"bundle_id" text NOT NULL,
	"push_token" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"disabled_reason" text,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_devices_platform_check" CHECK ("user_devices"."platform" IN ('ios')),
	CONSTRAINT "user_devices_apns_environment_check" CHECK ("user_devices"."apns_environment" IN ('sandbox', 'production')),
	CONSTRAINT "user_devices_disabled_reason_check" CHECK ("user_devices"."disabled_reason" IS NULL OR "user_devices"."disabled_reason" IN ('logout', 'session_revoked', 'token_reassigned', 'apns_unregistered', 'bad_token', 'user_unbind', 'account_deleted')),
	CONSTRAINT "user_devices_push_token_check" CHECK (length("user_devices"."push_token") BETWEEN 64 AND 256 AND "user_devices"."push_token" ~ '^[0-9a-f]+$')
);
--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_job_id_ai_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_session_id_refresh_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."refresh_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "push_outbox_job_event_idx" ON "push_outbox" USING btree ("job_id","event_type");--> statement-breakpoint
CREATE INDEX "push_outbox_pending_next_attempt_idx" ON "push_outbox" USING btree ("next_attempt_at") WHERE "push_outbox"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "user_devices_user_installation_idx" ON "user_devices" USING btree ("user_id","installation_id");--> statement-breakpoint
CREATE INDEX "user_devices_push_token_enabled_idx" ON "user_devices" USING btree ("push_token") WHERE "user_devices"."enabled" = true;--> statement-breakpoint
CREATE INDEX "user_devices_session_id_idx" ON "user_devices" USING btree ("session_id");
--> statement-breakpoint
COMMENT ON TABLE "user_devices" IS '用户推送设备登记表：按账号和安装实例保存 iOS APNs 设备令牌，并与会话生命周期联动停用';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."id" IS '设备登记主键，客户端解绑接口使用';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."user_id" IS '所属用户账号主键';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."session_id" IS '绑定的当前有效刷新会话主键，会话撤销时联动停用';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."installation_id" IS '客户端安装实例标识，与登录会话一致';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."platform" IS '设备平台标识，当前固定为 ios';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."apns_environment" IS 'APNs 推送环境：sandbox 或 production';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."bundle_id" IS 'iOS Bundle ID，发送时作为 apns-topic';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."push_token" IS 'APNs Device Token 十六进制字符串（小写，64-256 位）';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."enabled" IS '是否允许向该设备发送推送';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."disabled_reason" IS '设备停用原因（logout/session_revoked/token_reassigned/apns_unregistered/bad_token/user_unbind/account_deleted）';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."last_seen_at" IS '最近一次设备登记或心跳刷新时间';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."disabled_at" IS '设备被停用的时间';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."created_at" IS '记录创建时间';--> statement-breakpoint
COMMENT ON COLUMN "user_devices"."updated_at" IS '记录最后更新时间';--> statement-breakpoint
COMMENT ON TABLE "push_outbox" IS '事务性推送发件箱表：Worker 在任务成功落库同事务写入待发通知，由独立消费循环投递 APNs';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."id" IS '发件箱记录主键';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."user_id" IS '目标用户账号主键';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."job_id" IS '关联的 AI 任务主键，任务删除时级联清理';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."event_type" IS '推送事件类型（recipe_generate_succeeded/meal_analysis_succeeded）';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."target_entity_type" IS '点击通知后跳转的目标实体类型（recipe/meal）';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."target_entity_id" IS '点击通知后跳转的目标实体主键';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."payload_json" IS '脱敏后的推送载荷（title、body、route 路由信息）';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."status" IS '投递状态：pending/sent/skipped/failed';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."attempt_count" IS '已尝试投递次数';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."max_attempts" IS '最大投递重试次数';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."next_attempt_at" IS '下次允许调度投递的时间';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."last_error_code" IS '最近一次失败错误码或 APNs reason（不含敏感信息）';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."sent_at" IS '推送成功投递时间';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."created_at" IS '记录创建时间';--> statement-breakpoint
COMMENT ON COLUMN "push_outbox"."updated_at" IS '记录最后更新时间';
