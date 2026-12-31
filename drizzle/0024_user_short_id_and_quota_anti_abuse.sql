CREATE TABLE "quota_identity_fingerprints" (
	"identity_hash" text PRIMARY KEY NOT NULL,
	"first_month_bonus_claimed" boolean DEFAULT true NOT NULL,
	"last_period_key" text NOT NULL,
	"last_period_free_used" integer DEFAULT 0 NOT NULL,
	"deletion_count" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quota_identity_fingerprints_hash_check" CHECK ("quota_identity_fingerprints"."identity_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "quota_identity_fingerprints_period_key_check" CHECK ("quota_identity_fingerprints"."last_period_key" ~ '^\d{4}-\d{2}$'),
	CONSTRAINT "quota_identity_fingerprints_free_used_check" CHECK ("quota_identity_fingerprints"."last_period_free_used" >= 0),
	CONSTRAINT "quota_identity_fingerprints_deletion_count_check" CHECK ("quota_identity_fingerprints"."deletion_count" >= 1)
);
--> statement-breakpoint
CREATE TABLE "user_quota_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"period_key" text,
	"units" integer DEFAULT 0 NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_quota_adjustments_kind_check" CHECK ("user_quota_adjustments"."kind" IN ('revoke_first_month_bonus', 'carryover_free_usage')),
	CONSTRAINT "user_quota_adjustments_units_check" CHECK ("user_quota_adjustments"."units" >= 0),
	CONSTRAINT "user_quota_adjustments_period_key_check" CHECK ("user_quota_adjustments"."period_key" IS NULL OR "user_quota_adjustments"."period_key" ~ '^\d{4}-\d{2}$'),
	CONSTRAINT "user_quota_adjustments_kind_invariant_check" CHECK (("user_quota_adjustments"."kind" = 'carryover_free_usage' AND "user_quota_adjustments"."period_key" IS NOT NULL) OR ("user_quota_adjustments"."kind" = 'revoke_first_month_bonus' AND "user_quota_adjustments"."units" = 0))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "short_id" text;--> statement-breakpoint
DO $$
DECLARE
	user_row RECORD;
	candidate text;
BEGIN
	FOR user_row IN SELECT id FROM "users" WHERE "short_id" IS NULL LOOP
		LOOP
			candidate := (floor(random() * 90000000)::bigint + 10000000)::text;
			EXIT WHEN NOT EXISTS (SELECT 1 FROM "users" WHERE "short_id" = candidate);
		END LOOP;
		UPDATE "users" SET "short_id" = candidate WHERE id = user_row.id;
	END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "short_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "user_quota_adjustments" ADD CONSTRAINT "user_quota_adjustments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_quota_adjustments_user_kind_period_idx" ON "user_quota_adjustments" USING btree ("user_id","kind","period_key");--> statement-breakpoint
CREATE UNIQUE INDEX "users_short_id_idx" ON "users" USING btree ("short_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_short_id_check" CHECK ("users"."short_id" ~ '^[1-9][0-9]{7}$');--> statement-breakpoint
COMMENT ON COLUMN "users"."short_id" IS '用户对外唯一 8 位纯数字短 ID，注册生成且终身不可修改，注销后不回收复用';--> statement-breakpoint
COMMENT ON TABLE "quota_identity_fingerprints" IS '跨账号反免费额度滥用指纹表，仅存不可逆 HMAC-SHA256 哈希与月度免费用量结转，零 PII';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."identity_hash" IS '第三方身份（provider:sub）经服务端 HMAC-SHA256 脱敏后的不可逆指纹';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."first_month_bonus_claimed" IS '该身份是否已享受过新用户首月免费 AI 额度加成';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."last_period_key" IS '最近一次结转免费 AI 用量对应的上海时区月份（YYYY-MM）';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."last_period_free_used" IS '该月份内已消耗的免费 AI 额度累计值（含多次注销重登累加）';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."deletion_count" IS '该身份历史触发注销结转的次数，仅用于风控观测';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."created_at" IS '指纹首次记录时间';--> statement-breakpoint
COMMENT ON COLUMN "quota_identity_fingerprints"."updated_at" IS '指纹最近更新时间';--> statement-breakpoint
COMMENT ON TABLE "user_quota_adjustments" IS '账号级稀疏额度策略调整表，与 users 和 ai_usage_ledger 解耦，账号清理时级联删除';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."id" IS '额度策略调整记录主键';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."user_id" IS '归属用户 ID，账号清理时级联删除';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."kind" IS '调整类型：revoke_first_month_bonus 取消首月加成；carryover_free_usage 结转当月已用免费次数';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."period_key" IS '生效的上海时区月份（YYYY-MM）；carryover_free_usage 必填，revoke_first_month_bonus 为空';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."units" IS '调整次数；carryover_free_usage 记录结转的当月已用免费次数，revoke_first_month_bonus 固定为 0';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."reason" IS '策略来源说明（如 account_deletion_reentry）';--> statement-breakpoint
COMMENT ON COLUMN "user_quota_adjustments"."created_at" IS '记录创建时间';