CREATE TABLE "entitlement_versions" (
	"environment" text NOT NULL,
	"product_id" text NOT NULL,
	"version" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"effective_until" timestamp with time zone,
	"terms" jsonb NOT NULL,
	CONSTRAINT "entitlement_versions_environment_product_id_version_pk" PRIMARY KEY("environment","product_id","version"),
	CONSTRAINT "entitlement_version_period" CHECK ("entitlement_versions"."effective_until" is null or "entitlement_versions"."effective_until">"entitlement_versions"."effective_from")
);

--> statement-breakpoint
COMMENT ON TABLE entitlement_versions IS '按环境和产品冻结的订阅服务条款，不含个人数据';
