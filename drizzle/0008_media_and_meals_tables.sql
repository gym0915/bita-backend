-- [INPUT]: 使用账号表、同步幂等表和媒体与食记契约。
-- [OUTPUT]: 创建媒体资产、媒体引用与食记表，扩展同步实体约束。
-- [POS]: 约束账号内媒体复用、引用角色和食记同步游标。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE "public"."meals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"meal_date" timestamp with time zone NOT NULL,
	"source_kind" text NOT NULL,
	"title" text,
	"recognition_input_role" text,
	"plating_json" jsonb,
	"pending_sticker_bounds_json" jsonb,
	"revision" integer DEFAULT 1 NOT NULL,
	"sync_seq" bigint NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meals_source_kind_check" CHECK ("meals"."source_kind" IN ('image', 'recipe')),
	CONSTRAINT "meals_recognition_input_role_check" CHECK ("meals"."recognition_input_role" IS NULL OR "meals"."recognition_input_role" IN ('original', 'foreground')),
	CONSTRAINT "meals_revision_check" CHECK ("meals"."revision" >= 1),
	CONSTRAINT "meals_sync_seq_check" CHECK ("meals"."sync_seq" >= 1)
);
--> statement-breakpoint
CREATE TABLE "public"."media_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"purpose" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"verified_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"storage_deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_assets_sha256_check" CHECK ("media_assets"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "media_assets_mime_type_check" CHECK ("media_assets"."mime_type" IN ('image/png', 'image/jpeg', 'image/webp', 'image/heic')),
	CONSTRAINT "media_assets_byte_size_check" CHECK ("media_assets"."byte_size" > 0),
	CONSTRAINT "media_assets_width_check" CHECK ("media_assets"."width" > 0),
	CONSTRAINT "media_assets_height_check" CHECK ("media_assets"."height" > 0),
	CONSTRAINT "media_assets_purpose_check" CHECK ("media_assets"."purpose" IN ('display', 'original', 'foreground', 'plating_foreground', 'edible', 'crop', 'vision_sticker')),
	CONSTRAINT "media_assets_status_check" CHECK ("media_assets"."status" IN ('pending', 'ready', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "public"."media_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"media_asset_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_references_entity_type_check" CHECK ("media_references"."entity_type" IN ('meal', 'recipe')),
	CONSTRAINT "media_references_role_check" CHECK ("media_references"."role" IN ('display', 'original', 'foreground', 'plating_foreground', 'edible', 'crop', 'vision_sticker'))
);
--> statement-breakpoint
ALTER TABLE "public"."sync_mutations" DROP CONSTRAINT "sync_mutations_entity_type_check";
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD CONSTRAINT "meals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."media_assets" ADD CONSTRAINT "media_assets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."media_references" ADD CONSTRAINT "media_references_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."media_references" ADD CONSTRAINT "media_references_media_asset_id_media_assets_id_fk" FOREIGN KEY ("media_asset_id") REFERENCES "public"."media_assets"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "meals_user_sync_seq_idx" ON "public"."meals" USING btree ("user_id","sync_seq");
--> statement-breakpoint
CREATE INDEX "meals_user_meal_date_idx" ON "public"."meals" USING btree ("user_id","meal_date" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX "media_assets_object_key_idx" ON "public"."media_assets" USING btree ("object_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "media_assets_user_ready_sha256_idx" ON "public"."media_assets" USING btree ("user_id","sha256") WHERE "media_assets"."status" = 'ready' AND "media_assets"."deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "media_assets_user_status_created_idx" ON "public"."media_assets" USING btree ("user_id","status","created_at");
--> statement-breakpoint
CREATE INDEX "media_assets_pending_storage_delete_idx" ON "public"."media_assets" USING btree ("deleted_at") WHERE "media_assets"."status" = 'deleted' AND "media_assets"."storage_deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "media_references_user_entity_role_idx" ON "public"."media_references" USING btree ("user_id","entity_type","entity_id","role");
--> statement-breakpoint
CREATE INDEX "media_references_media_asset_id_idx" ON "public"."media_references" USING btree ("media_asset_id");
--> statement-breakpoint
ALTER TABLE "public"."sync_mutations" ADD CONSTRAINT "sync_mutations_entity_type_check" CHECK ("sync_mutations"."entity_type" IN ('recipe', 'meal'));
--> statement-breakpoint
COMMENT ON TABLE "public"."media_assets" IS '用户上传的媒体文件资产表，按账号隔离存储对象键、内容哈希与核验/清理生命周期状态';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."id" IS '媒体资产唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."user_id" IS '资产所属账号 ID，用于严格隔离访问与复用';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."object_key" IS '对象存储中的固定路径键，格式为 `users/{userId}/media/{assetId}.{ext}`';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."sha256" IS '文件二进制内容的 64 位小写 SHA-256 哈希，用于同账号去重复用';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."mime_type" IS '媒体 MIME 类型白名单值';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."byte_size" IS '文件字节大小，上传确认时需与对象存储实际大小一致';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."width" IS '图片像素宽度';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."height" IS '图片像素高度';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."purpose" IS '首次上传时的业务用途标记，仅用于统计排查，具体绑定角色以引用表为准';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."status" IS '资产状态：pending 待上传核验、ready 已就绪可用、deleted 已软删除';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."verified_at" IS '服务端通过 HeadObject 核验对象存在且大小一致的时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."deleted_at" IS '资产引用归零并标记软删除的时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."storage_deleted_at" IS '对象存储物理文件确认删除的时间；deleted 且为空表示待补偿清理';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."created_at" IS '记录创建时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_assets"."updated_at" IS '记录最近更新时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."media_references" IS '业务实体对媒体资产的活跃引用表，支撑同账号多处共享复用与删除前防误删保护';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."id" IS '引用记录唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."user_id" IS '所属账号 ID，必须与被引用资产及实体归属一致';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."media_asset_id" IS '被引用的媒体资产 ID，不级联删除以强制校验引用归零';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."entity_type" IS '引用方实体类型，当前支持 meal 与 recipe';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."entity_id" IS '引用方实体 ID，不设单表外键以支持多实体共享';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."role" IS '该图片在引用方实体中的具体角色';
--> statement-breakpoint
COMMENT ON COLUMN "public"."media_references"."created_at" IS '引用建立时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."meals" IS '食记核心记录表，承载跨端图片展示、摆盘编辑状态恢复、增量同步版本游标及后续营养分析关联主键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."id" IS '食记唯一标识，由客户端生成 UUID 并与多端对齐';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."user_id" IS '食记所属账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."meal_date" IS '用餐时间（带时区时间戳）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."source_kind" IS '食记来源：image 拍照/相册入记、recipe 由食谱转入';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."title" IS '食记可选展示标题，供跨端卡片显示';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."recognition_input_role" IS '执行识别所使用的输入图角色（original 或 foreground）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."plating_json" IS '摆盘编辑恢复状态（器皿 ID、缩放位移旋转、禁用标记、前景引用与可摆盘识别坐标）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."pending_sticker_bounds_json" IS '待生成贴纸的归一化裁切框，贴纸生成完成后为 NULL';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."revision" IS '食记乐观锁版本号，每次有效更新或软删除递增 1';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."sync_seq" IS '账号内单调递增同步序号，与 recipes 共用 users.last_sync_seq';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."deleted_at" IS '软删除时间，非空表示已删除墓碑';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."created_at" IS '食记创建时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."updated_at" IS '食记最近更新时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."entity_type" IS '同步实体类型，recipe 表示食谱，meal 表示食记';
