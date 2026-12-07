ALTER TABLE "recipes" ALTER COLUMN "schema_version" SET DEFAULT 'v1';--> statement-breakpoint
UPDATE "recipes" SET "schema_version" = 'v1' WHERE "schema_version" = 'v26';--> statement-breakpoint
COMMENT ON COLUMN "recipes"."schema_version" IS '服务端食谱结构契约版本，当前为 v1（对齐 iOS RecipeDraft 与 Prompt v1.2.0）';--> statement-breakpoint
COMMENT ON COLUMN "recipes"."content_json" IS '通过服务端食谱契约（当前 v1）校验的结构化食谱 JSON';
