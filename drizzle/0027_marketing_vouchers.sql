CREATE TABLE "campaign_identity_claims" (
	"campaign_id" uuid NOT NULL,
	"identity_hash" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_identity_claims_campaign_id_identity_hash_pk" PRIMARY KEY("campaign_id","identity_hash")
);
--> statement-breakpoint
CREATE TABLE "marketing_campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"audience_type" text DEFAULT 'new_user' NOT NULL,
	"trigger_event" text DEFAULT 'user_registered' NOT NULL,
	"activation_mode" text DEFAULT 'auto_on_grant' NOT NULL,
	"campaign_starts_at" timestamp with time zone,
	"campaign_ends_at" timestamp with time zone,
	"reward_type" text DEFAULT 'ai_quota_pack' NOT NULL,
	"reward_payload" jsonb NOT NULL,
	"reward_validity_days" integer,
	"per_user_limit" integer DEFAULT 1 NOT NULL,
	"anti_abuse_scope" text DEFAULT 'identity_fingerprint' NOT NULL,
	"published_at" timestamp with time zone,
	"deleted_granted_users" integer DEFAULT 0 NOT NULL,
	"deleted_activated_users" integer DEFAULT 0 NOT NULL,
	"deleted_granted_units" integer DEFAULT 0 NOT NULL,
	"deleted_settled_units" integer DEFAULT 0 NOT NULL,
	"deleted_released_units" integer DEFAULT 0 NOT NULL,
	"deleted_exhausted_users" integer DEFAULT 0 NOT NULL,
	"deleted_expired_users" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "marketing_campaigns_code_unique" UNIQUE("code"),
	CONSTRAINT "marketing_campaigns_code_check" CHECK ("marketing_campaigns"."code" ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
	CONSTRAINT "marketing_campaigns_name_check" CHECK (length(trim("marketing_campaigns"."name")) between 1 and 100),
	CONSTRAINT "marketing_campaigns_description_check" CHECK (length("marketing_campaigns"."description")<=500),
	CONSTRAINT "marketing_campaigns_status_check" CHECK ("marketing_campaigns"."status" in ('draft','published','paused','ended')),
	CONSTRAINT "marketing_campaigns_audience_check" CHECK ("marketing_campaigns"."audience_type" in ('new_user','all','returning','specific_users')),
	CONSTRAINT "marketing_campaigns_event_check" CHECK ("marketing_campaigns"."trigger_event" in ('user_registered','first_meal_logged','first_recipe_created','manual_claim','admin_grant')),
	CONSTRAINT "marketing_campaigns_activation_check" CHECK ("marketing_campaigns"."activation_mode" in ('auto_on_grant','auto_on_first_use','manual_claim')),
	CONSTRAINT "marketing_campaigns_reward_check" CHECK ("marketing_campaigns"."reward_type" in ('ai_quota_pack','plate_unlock','pro_trial')),
	CONSTRAINT "marketing_campaigns_days_check" CHECK ("marketing_campaigns"."reward_validity_days" between 1 and 3650),
	CONSTRAINT "marketing_campaigns_limit_check" CHECK ("marketing_campaigns"."per_user_limit"=1),
	CONSTRAINT "marketing_campaigns_scope_check" CHECK ("marketing_campaigns"."anti_abuse_scope" in ('identity_fingerprint','user')),
	CONSTRAINT "marketing_campaigns_window_check" CHECK ("marketing_campaigns"."campaign_ends_at">="marketing_campaigns"."campaign_starts_at"),
	CONSTRAINT "marketing_campaigns_deleted_granted_users_check" CHECK ("marketing_campaigns"."deleted_granted_users">=0),
	CONSTRAINT "marketing_campaigns_deleted_activated_users_check" CHECK ("marketing_campaigns"."deleted_activated_users">=0),
	CONSTRAINT "marketing_campaigns_deleted_granted_units_check" CHECK ("marketing_campaigns"."deleted_granted_units">=0),
	CONSTRAINT "marketing_campaigns_deleted_settled_units_check" CHECK ("marketing_campaigns"."deleted_settled_units">=0),
	CONSTRAINT "marketing_campaigns_deleted_released_units_check" CHECK ("marketing_campaigns"."deleted_released_units">=0),
	CONSTRAINT "marketing_campaigns_deleted_exhausted_users_check" CHECK ("marketing_campaigns"."deleted_exhausted_users">=0),
	CONSTRAINT "marketing_campaigns_deleted_expired_users_check" CHECK ("marketing_campaigns"."deleted_expired_users">=0)
);
--> statement-breakpoint
CREATE TABLE "monthly_quota_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tier" text NOT NULL,
	"effective_period_key" text NOT NULL,
	"monthly_units" integer NOT NULL,
	"status" text NOT NULL,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monthly_quota_rules_tier_check" CHECK ("monthly_quota_rules"."tier" in ('free','pro')),
	CONSTRAINT "monthly_quota_rules_units_check" CHECK ("monthly_quota_rules"."monthly_units" between 0 and 100000),
	CONSTRAINT "monthly_quota_rules_status_check" CHECK ("monthly_quota_rules"."status" in ('active','scheduled','cancelled','superseded')),
	CONSTRAINT "monthly_quota_rules_note_check" CHECK (length("monthly_quota_rules"."note")<=200),
	CONSTRAINT "monthly_quota_rules_period_check" CHECK ("monthly_quota_rules"."effective_period_key" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
CREATE TABLE "user_vouchers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"campaign_id" uuid,
	"monthly_rule_id" uuid,
	"tier_scope" text,
	"period_key" text,
	"grant_seq" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"reward_type" text DEFAULT 'ai_quota_pack' NOT NULL,
	"total_units" integer NOT NULL,
	"reserved_units" integer DEFAULT 0 NOT NULL,
	"used_units" integer DEFAULT 0 NOT NULL,
	"validity_days" integer,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_vouchers_source_check" CHECK ("user_vouchers"."source_kind" in ('campaign','monthly_reset')),
	CONSTRAINT "user_vouchers_tier_check" CHECK ("user_vouchers"."tier_scope" in ('free','pro')),
	CONSTRAINT "user_vouchers_seq_check" CHECK ("user_vouchers"."grant_seq">=1),
	CONSTRAINT "user_vouchers_status_check" CHECK ("user_vouchers"."status" in ('pending_activation','active','exhausted','expired','revoked')),
	CONSTRAINT "user_vouchers_units_check" CHECK ("user_vouchers"."total_units">=0 and "user_vouchers"."reserved_units">=0 and "user_vouchers"."used_units">=0 and "user_vouchers"."used_units"+"user_vouchers"."reserved_units"<="user_vouchers"."total_units"),
	CONSTRAINT "user_vouchers_origin_check" CHECK (("user_vouchers"."source_kind"='campaign' and "user_vouchers"."campaign_id" is not null and "user_vouchers"."period_key" is null and "user_vouchers"."tier_scope" is null) or ("user_vouchers"."source_kind"='monthly_reset' and "user_vouchers"."campaign_id" is null and "user_vouchers"."period_key" is not null and "user_vouchers"."tier_scope" is not null)),
	CONSTRAINT "user_vouchers_period_check" CHECK ("user_vouchers"."period_key" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
ALTER TABLE "ai_usage_ledger" ADD COLUMN "voucher_id" uuid;--> statement-breakpoint
ALTER TABLE "campaign_identity_claims" ADD CONSTRAINT "campaign_identity_claims_campaign_id_marketing_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."marketing_campaigns"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD CONSTRAINT "marketing_campaigns_created_by_admin_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monthly_quota_rules" ADD CONSTRAINT "monthly_quota_rules_created_by_admin_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_campaign_id_marketing_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."marketing_campaigns"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_monthly_rule_id_monthly_quota_rules_id_fk" FOREIGN KEY ("monthly_rule_id") REFERENCES "public"."monthly_quota_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "monthly_quota_rules_candidate_idx" ON "monthly_quota_rules" USING btree ("tier","effective_period_key") WHERE "monthly_quota_rules"."status" in ('active','scheduled');--> statement-breakpoint
CREATE UNIQUE INDEX "user_vouchers_campaign_idx" ON "user_vouchers" USING btree ("campaign_id","user_id","grant_seq") WHERE "user_vouchers"."source_kind"='campaign';--> statement-breakpoint
CREATE UNIQUE INDEX "user_vouchers_month_idx" ON "user_vouchers" USING btree ("user_id","period_key","tier_scope") WHERE "user_vouchers"."source_kind"='monthly_reset';--> statement-breakpoint
CREATE INDEX "user_vouchers_available_idx" ON "user_vouchers" USING btree ("user_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "user_vouchers_grants_idx" ON "user_vouchers" USING btree ("campaign_id","status","granted_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "ai_usage_ledger" ADD CONSTRAINT "ai_usage_ledger_voucher_id_user_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "public"."user_vouchers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_usage_ledger_voucher_idx" ON "ai_usage_ledger" USING btree ("voucher_id");
--> statement-breakpoint
COMMENT ON TABLE marketing_campaigns IS '营销活动与已注销用户匿名统计';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.id IS '主键';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.code IS '唯一活动编码';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.name IS '活动名称';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.description IS '活动说明';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.status IS '活动发布状态';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.audience_type IS '目标客群';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.trigger_event IS '发放触发事件';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.activation_mode IS '券激活方式';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.campaign_starts_at IS '领取开始时间，空表示发布即开始';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.campaign_ends_at IS '领取截止时间，空表示永久';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.reward_type IS '奖品类型';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.reward_payload IS '奖品配置，units为赠送次数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.reward_validity_days IS '激活起有效天数，空表示永久';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.per_user_limit IS '每人限领次数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.anti_abuse_scope IS '限领依据，身份指纹或账号';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.published_at IS '首次发布时间';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_granted_users IS '已注销用户累计发放人数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_activated_users IS '已注销用户累计激活人数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_granted_units IS '已注销用户累计发放次数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_settled_units IS '已注销用户累计成功核销次数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_released_units IS '已注销用户累计失败退回次数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_exhausted_users IS '已注销用户累计用完人数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.deleted_expired_users IS '已注销用户累计过期人数';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.created_by IS '创建管理员，删除后置空';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN marketing_campaigns.updated_at IS '最后更新时间';
--> statement-breakpoint
COMMENT ON TABLE monthly_quota_rules IS '按订阅档位和上海自然月生效的额度规则';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.id IS '主键';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.tier IS '适用订阅档位';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.effective_period_key IS '起始生效月份';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.monthly_units IS '每月额度次数';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.status IS '规则版本状态';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.note IS '变更说明';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.created_by IS '创建管理员，删除后置空';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN monthly_quota_rules.updated_at IS '最后更新时间';
--> statement-breakpoint
COMMENT ON TABLE user_vouchers IS '用户月度额度包和营销活动券';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.id IS '主键';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.user_id IS '持券账号';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.source_kind IS '发放来源';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.campaign_id IS '来源活动编号';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.monthly_rule_id IS '来源月度规则编号';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.tier_scope IS '月度包适用档位';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.period_key IS '月度包所属上海自然月';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.grant_seq IS '同一活动的发放序号';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.status IS '券状态，过期按到期时间动态判断';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.reward_type IS '奖品类型';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.total_units IS '发放总次数';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.reserved_units IS '任务预占次数';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.used_units IS '已用次数，含免费月包结转';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.validity_days IS '发放时冻结的有效天数';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.granted_at IS '发放时间';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.activated_at IS '激活时间';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.expires_at IS '失效时间，已激活且为空表示永久';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN user_vouchers.updated_at IS '最后更新时间';
--> statement-breakpoint
COMMENT ON TABLE campaign_identity_claims IS '跨账号注销保留的活动限领指纹';
--> statement-breakpoint
COMMENT ON COLUMN campaign_identity_claims.campaign_id IS '来源活动编号';
--> statement-breakpoint
COMMENT ON COLUMN campaign_identity_claims.identity_hash IS '不含明文身份的领取指纹';
--> statement-breakpoint
COMMENT ON COLUMN campaign_identity_claims.claimed_at IS '领取时间';
--> statement-breakpoint
COMMENT ON COLUMN ai_usage_ledger.voucher_id IS '任务预占的原额度包，免计费任务为空';
--> statement-breakpoint
INSERT INTO monthly_quota_rules (tier,effective_period_key,monthly_units,status) VALUES ('free','2026-01',20,'active'),('pro','2026-01',300,'active');
