ALTER TABLE "plating_assets" ALTER COLUMN "kind" SET DEFAULT 'complete_plate';--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "plain_object_key" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "plain_image_url" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "plain_sha256" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "texture_object_key" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "texture_image_url" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "texture_sha256" text;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "uploaded_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD CONSTRAINT "plating_assets_plain_sha256_check" CHECK ("plating_assets"."plain_sha256" IS NULL OR "plating_assets"."plain_sha256" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "plating_assets" ADD CONSTRAINT "plating_assets_texture_sha256_check" CHECK ("plating_assets"."texture_sha256" IS NULL OR "plating_assets"."texture_sha256" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
UPDATE "plating_assets" SET "published_at" = "created_at" WHERE "status" = 'published' AND "published_at" IS NULL;
--> statement-breakpoint
COMMENT ON TABLE plating_assets IS '动态摆盘公共素材目录表（单盘三图合发：独立素盘图 + 独立纹理图 + 完整盘子图及结构化参数）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.kind IS '素材分类（默认 complete_plate 表示单盘三图完整盘子包；保留兼容历史枚举 plain_plate / texture）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.object_key IS '完整盘子主图对象存储键';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.image_url IS '完整盘子主图公开访问地址';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.thumb_object_key IS '完整盘子缩略图对象存储键（可选）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.thumb_url IS '完整盘子缩略图公开访问地址（可选）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.sha256 IS '完整盘子主图内容 SHA-256 十六进制摘要';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.mime_type IS '完整盘子主图 MIME 类型';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.byte_size IS '完整盘子主图文件字节数';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.width IS '完整盘子主图像素宽度';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.height IS '完整盘子主图像素高度';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.plain_object_key IS '独立素盘图对象存储键';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.plain_image_url IS '独立素盘图公开访问地址';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.plain_sha256 IS '独立素盘图内容 SHA-256 十六进制摘要';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.texture_object_key IS '独立纹理图对象存储键';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.texture_image_url IS '独立纹理图公开访问地址';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.texture_sha256 IS '独立纹理图内容 SHA-256 十六进制摘要';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.uploaded_at IS '素材上传或最近一次图片替换时间';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.published_at IS '首次或最近一次发布时间';
