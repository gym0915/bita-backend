CREATE TABLE "ai_usage_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"job_type" text NOT NULL,
	"target_meal_id" uuid,
	"period_key" text NOT NULL,
	"day_key" text NOT NULL,
	"units" integer NOT NULL,
	"status" text NOT NULL,
	"release_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"tier" text NOT NULL,
	CONSTRAINT "ai_usage_ledger_job_id_unique" UNIQUE("job_id"),
	CONSTRAINT "ai_usage_ledger_units_check" CHECK ("ai_usage_ledger"."units" >= 0),
	CONSTRAINT "ai_usage_ledger_status_check" CHECK ("ai_usage_ledger"."status" IN ('reserved', 'settled', 'released')),
	CONSTRAINT "ai_usage_ledger_tier_check" CHECK ("ai_usage_ledger"."tier" IN ('free', 'pro'))
);
--> statement-breakpoint
CREATE TABLE "app_store_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notification_uuid" text NOT NULL,
	"notification_type" text NOT NULL,
	"subtype" text,
	"environment" text NOT NULL,
	"original_transaction_id" text,
	"signed_date" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_store_notifications_notification_uuid_unique" UNIQUE("notification_uuid"),
	CONSTRAINT "app_store_notifications_environment_check" CHECK ("app_store_notifications"."environment" IN ('sandbox', 'production')),
	CONSTRAINT "app_store_notifications_status_check" CHECK ("app_store_notifications"."status" IN ('processed', 'ignored_stale', 'ignored_unknown_user', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "app_store_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"original_transaction_id" text NOT NULL,
	"transaction_id" text NOT NULL,
	"product_id" text NOT NULL,
	"environment" text NOT NULL,
	"offer_type" integer,
	"purchase_date" timestamp with time zone NOT NULL,
	"expires_date" timestamp with time zone,
	"revocation_date" timestamp with time zone,
	"revocation_reason" integer,
	"signed_date" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_store_transactions_transaction_id_unique" UNIQUE("transaction_id"),
	CONSTRAINT "app_store_transactions_environment_check" CHECK ("app_store_transactions"."environment" IN ('sandbox', 'production')),
	CONSTRAINT "app_store_transactions_source_check" CHECK ("app_store_transactions"."source" IN ('client_sync', 'notification', 'reconcile'))
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"environment" text NOT NULL,
	"original_transaction_id" text NOT NULL,
	"latest_transaction_id" text NOT NULL,
	"product_id" text NOT NULL,
	"status" text NOT NULL,
	"is_trial" boolean DEFAULT false NOT NULL,
	"auto_renew_status" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"grace_period_expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_signed_date" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_original_transaction_id_unique" UNIQUE("original_transaction_id"),
	CONSTRAINT "subscriptions_provider_check" CHECK ("subscriptions"."provider" IN ('apple')),
	CONSTRAINT "subscriptions_environment_check" CHECK ("subscriptions"."environment" IN ('sandbox', 'production')),
	CONSTRAINT "subscriptions_status_check" CHECK ("subscriptions"."status" IN ('active', 'grace_period', 'billing_retry', 'expired', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "app_account_token" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_usage_ledger" ADD CONSTRAINT "ai_usage_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage_ledger" ADD CONSTRAINT "ai_usage_ledger_job_id_ai_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_store_transactions" ADD CONSTRAINT "app_store_transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_usage_ledger_user_period_status_idx" ON "ai_usage_ledger" USING btree ("user_id","period_key","status");--> statement-breakpoint
CREATE INDEX "ai_usage_ledger_user_day_type_idx" ON "ai_usage_ledger" USING btree ("user_id","day_key","job_type","status");--> statement-breakpoint
CREATE INDEX "ai_usage_ledger_user_meal_type_idx" ON "ai_usage_ledger" USING btree ("user_id","target_meal_id","job_type","status");--> statement-breakpoint
CREATE INDEX "subscriptions_user_id_idx" ON "subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "subscriptions_status_expires_idx" ON "subscriptions" USING btree ("status","expires_at");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_app_account_token_unique" UNIQUE("app_account_token");
--> statement-breakpoint
COMMENT ON COLUMN users.app_account_token IS '传给 StoreKit 2 的账号关联令牌，用于交易与通知反查内部账号';
--> statement-breakpoint
COMMENT ON TABLE subscriptions IS '用户订阅状态主表';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.id IS '订阅记录主键';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.user_id IS '所属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.provider IS '计费渠道';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.environment IS '交易环境';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.original_transaction_id IS 'Apple 原始交易号（整条订阅生命周期唯一标识）';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.latest_transaction_id IS '最近一次生效的交易号';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.product_id IS '当前商品 ID';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.status IS '订阅状态';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.is_trial IS '当前周期是否处于免费试用期（Apple offerType = 1）';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.auto_renew_status IS '是否开启自动续订';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.expires_at IS '当前周期到期时间';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.grace_period_expires_at IS '宽限期截止时间（如有）';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.revoked_at IS '退款/撤销时间（如有）';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.last_signed_date IS '最近一次更新该状态的 Apple 签名时间（防乱序覆盖）';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN subscriptions.updated_at IS '更新时间';
--> statement-breakpoint
COMMENT ON TABLE app_store_transactions IS 'Apple 交易流水幂等表';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.id IS '主键';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.user_id IS '所属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.original_transaction_id IS '原始交易号';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.transaction_id IS '单笔交易号（幂等去重键）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.product_id IS '商品 ID';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.environment IS '交易环境';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.offer_type IS 'Apple 优惠类型码（1 表示 Introductory Offer，含免费试用）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.purchase_date IS '购买时间';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.expires_date IS '到期时间';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.revocation_date IS '退款/撤销时间';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.revocation_reason IS 'Apple 撤销原因码';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.signed_date IS 'Apple JWS 签名时间';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.source IS '交易来源';
--> statement-breakpoint
COMMENT ON COLUMN app_store_transactions.created_at IS '入库时间';
--> statement-breakpoint
COMMENT ON TABLE app_store_notifications IS 'Apple 服务端通知幂等与审计表';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.id IS '主键';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.notification_uuid IS 'Apple 通知全局唯一 ID（幂等去重键）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.notification_type IS '通知主类型（如 DID_RENEW、EXPIRED、REFUND）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.subtype IS '通知子类型（如 GRACE_PERIOD、AUTO_RENEW_DISABLED）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.environment IS '通知环境';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.original_transaction_id IS '关联原始交易号（TEST 通知可为空）';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.signed_date IS 'Apple 通知签名时间';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.status IS '处理结果状态';
--> statement-breakpoint
COMMENT ON COLUMN app_store_notifications.created_at IS '接收时间';
--> statement-breakpoint
COMMENT ON TABLE ai_usage_ledger IS 'AI 额度预占与结算账本';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.id IS '账本主键';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.user_id IS '所属用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.job_id IS '关联 AI 任务 ID（幂等去重键）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.job_type IS '任务类型（recipe_generate / meal_image_analysis / recipe_nutrition / meal_edit 等）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.target_meal_id IS '关联食记 ID（meal_edit 用于判定单条食记免费微调名额）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.period_key IS '计费月键（如 2026-12，按 Asia/Shanghai 自然月）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.day_key IS '计费日键（如 2026-12-29，按 Asia/Shanghai 自然日，用于 Pro 语音日软上限）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.units IS '本次消耗额度单位数（免费微调与 Pro 语音修改记 0）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.status IS '账本状态：预占中 / 已结算 / 已释放';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.release_reason IS '释放原因（如 job_failed、queue_timeout、zombie_recovered）';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.created_at IS '预占时间';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.settled_at IS '结算或释放时间';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.tier IS '预占时的权益档位，用于区分语音减免';
