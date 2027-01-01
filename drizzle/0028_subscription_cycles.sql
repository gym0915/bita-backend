CREATE TABLE "subscription_cycle_usage" (
	"cycle_hash" text PRIMARY KEY NOT NULL,
	"version" text DEFAULT 'v1' NOT NULL,
	"total_units" integer NOT NULL,
	"used_units" integer NOT NULL,
	"reserved_units" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cycle_usage_bounds" CHECK ("subscription_cycle_usage"."used_units" >= 0 and "subscription_cycle_usage"."reserved_units" >= 0 and "subscription_cycle_usage"."used_units" + "subscription_cycle_usage"."reserved_units" <= "subscription_cycle_usage"."total_units")
);
--> statement-breakpoint
ALTER TABLE "marketing_campaigns" DROP CONSTRAINT "marketing_campaigns_event_check";--> statement-breakpoint
ALTER TABLE "marketing_campaigns" DROP CONSTRAINT "marketing_campaigns_limit_check";--> statement-breakpoint
ALTER TABLE "user_vouchers" DROP CONSTRAINT "user_vouchers_source_check";--> statement-breakpoint
ALTER TABLE "user_vouchers" DROP CONSTRAINT "user_vouchers_origin_check";--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD COLUMN "target_tiers" text[] DEFAULT ARRAY['free']::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD COLUMN "pro_plans" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD COLUMN "target_short_ids" text[] DEFAULT ARRAY[]::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD COLUMN "max_recipients" integer DEFAULT 1000 NOT NULL;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD COLUMN "max_units" integer DEFAULT 100000 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD COLUMN "grant_event_key" text;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD COLUMN "granted_by" uuid;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD COLUMN "grant_reason" text;--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD COLUMN "subscription_cycle_key" text;--> statement-breakpoint
CREATE INDEX "cycle_expiry_idx" ON "subscription_cycle_usage" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_granted_by_admin_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_vouchers_campaign_event_idx" ON "user_vouchers" USING btree ("campaign_id","user_id","grant_event_key");--> statement-breakpoint
CREATE UNIQUE INDEX "user_vouchers_cycle_idx" ON "user_vouchers" USING btree ("user_id","subscription_cycle_key");--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD CONSTRAINT "marketing_campaigns_event_check" CHECK ("marketing_campaigns"."trigger_event" in ('user_registered','user_login','trial_started','first_paid','paid_renewal','first_meal_logged','first_recipe_created','manual_claim','admin_grant'));--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD CONSTRAINT "marketing_campaigns_limit_check" CHECK ("marketing_campaigns"."per_user_limit">=1 AND "marketing_campaigns"."max_recipients">0 AND "marketing_campaigns"."max_units">0);--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_cycle_check" CHECK (("user_vouchers"."source_kind" in ('trial','pro_subscription_cycle')) = ("user_vouchers"."subscription_cycle_key" is not null));--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_source_check" CHECK ("user_vouchers"."source_kind" in ('campaign','monthly_reset','trial','pro_subscription_cycle'));--> statement-breakpoint
ALTER TABLE "user_vouchers" ADD CONSTRAINT "user_vouchers_origin_check" CHECK (("user_vouchers"."source_kind"='campaign' and "user_vouchers"."campaign_id" is not null and "user_vouchers"."period_key" is null and "user_vouchers"."tier_scope" is null) or ("user_vouchers"."source_kind"='monthly_reset' and "user_vouchers"."campaign_id" is null and "user_vouchers"."period_key" is not null and "user_vouchers"."tier_scope" is not null) or ("user_vouchers"."source_kind" in ('trial','pro_subscription_cycle') and "user_vouchers"."tier_scope"='pro' and "user_vouchers"."period_key" is null and "user_vouchers"."campaign_id" is null and "user_vouchers"."expires_at" is not null));
--> statement-breakpoint
COMMENT ON TABLE subscription_cycle_usage IS '当期订阅用量与权益版本，仅按周期摘要关联';
--> statement-breakpoint
CREATE FUNCTION sync_subscription_cycle_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE snapshot subscription_cycle_usage%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE subscription_cycle_usage SET reserved_units = 0
    WHERE cycle_hash = OLD.subscription_cycle_key;
    RETURN OLD;
  END IF;
  IF NEW.subscription_cycle_key IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO subscription_cycle_usage(cycle_hash,total_units,used_units,reserved_units,expires_at)
    VALUES (NEW.subscription_cycle_key,NEW.total_units,NEW.used_units,NEW.reserved_units,NEW.expires_at)
    ON CONFLICT (cycle_hash) DO NOTHING;
    SELECT * INTO STRICT snapshot FROM subscription_cycle_usage
    WHERE cycle_hash = NEW.subscription_cycle_key FOR UPDATE;
    NEW.total_units := snapshot.total_units;
    NEW.used_units := snapshot.used_units;
    NEW.reserved_units := snapshot.reserved_units;
    IF NEW.used_units >= NEW.total_units THEN NEW.status := 'exhausted'; END IF;
  ELSE
    UPDATE subscription_cycle_usage
    SET used_units = NEW.used_units, reserved_units = NEW.reserved_units, expires_at = NEW.expires_at
    WHERE cycle_hash = NEW.subscription_cycle_key;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sync_cycle_balance BEFORE INSERT OR UPDATE OF used_units,reserved_units,expires_at OR DELETE ON user_vouchers
FOR EACH ROW EXECUTE FUNCTION sync_subscription_cycle_usage();
