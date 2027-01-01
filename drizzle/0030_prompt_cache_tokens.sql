ALTER TABLE "prompt_invocations" ADD COLUMN "cache_miss_tokens" integer;--> statement-breakpoint
ALTER TABLE "prompt_invocations" ADD COLUMN "cache_hit_tokens" integer;--> statement-breakpoint
ALTER TABLE "prompt_invocations" ADD CONSTRAINT "prompt_invocations_cache_miss_tokens_check" CHECK ("prompt_invocations"."cache_miss_tokens" >= 0);--> statement-breakpoint
ALTER TABLE "prompt_invocations" ADD CONSTRAINT "prompt_invocations_cache_hit_tokens_check" CHECK ("prompt_invocations"."cache_hit_tokens" >= 0);--> statement-breakpoint
COMMENT ON COLUMN "prompt_invocations"."cache_hit_tokens" IS '本次调用命中提示词缓存的输入 Token 数，未知时为空。';--> statement-breakpoint
COMMENT ON COLUMN "prompt_invocations"."cache_miss_tokens" IS '本次调用未命中提示词缓存的输入 Token 数，取供应商上报值或输入量减命中量，未知时为空。';
