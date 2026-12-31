CREATE TABLE "admin_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admin_user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "admin_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_users_username_unique" UNIQUE("username"),
	CONSTRAINT "admin_users_username_check" CHECK (length(trim("admin_users"."username")) > 0),
	CONSTRAINT "admin_users_display_name_check" CHECK (length(trim("admin_users"."display_name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "plating_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"status" text DEFAULT 'published' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"object_key" text NOT NULL,
	"image_url" text NOT NULL,
	"thumb_object_key" text,
	"thumb_url" text,
	"sha256" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"meta_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plating_assets_code_unique" UNIQUE("code"),
	CONSTRAINT "plating_assets_kind_check" CHECK ("plating_assets"."kind" IN ('plain_plate', 'texture', 'complete_plate')),
	CONSTRAINT "plating_assets_status_check" CHECK ("plating_assets"."status" IN ('published', 'retired')),
	CONSTRAINT "plating_assets_sha256_check" CHECK ("plating_assets"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "plating_assets_byte_size_check" CHECK ("plating_assets"."byte_size" > 0),
	CONSTRAINT "plating_assets_width_check" CHECK ("plating_assets"."width" > 0),
	CONSTRAINT "plating_assets_height_check" CHECK ("plating_assets"."height" > 0)
);
--> statement-breakpoint
CREATE TABLE "user_daily_activity" (
	"user_id" uuid NOT NULL,
	"active_date" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_source" text NOT NULL,
	CONSTRAINT "user_daily_activity_user_id_active_date_pk" PRIMARY KEY("user_id","active_date"),
	CONSTRAINT "user_daily_activity_date_check" CHECK ("user_daily_activity"."active_date" ~ '^\d{4}-\d{2}-\d{2}$'),
	CONSTRAINT "user_daily_activity_source_check" CHECK ("user_daily_activity"."last_source" IN ('login', 'refresh', 'api'))
);
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_user_id_admin_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD CONSTRAINT "plating_assets_created_by_admin_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_daily_activity" ADD CONSTRAINT "user_daily_activity_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_sessions_admin_user_id_idx" ON "admin_sessions" USING btree ("admin_user_id");--> statement-breakpoint
CREATE INDEX "plating_assets_kind_status_sort_idx" ON "plating_assets" USING btree ("kind","status","sort_order","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "user_daily_activity_date_user_idx" ON "user_daily_activity" USING btree ("active_date","user_id");

--> statement-breakpoint
COMMENT ON TABLE admin_users IS '运营后台管理员账号表';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.id IS '管理员主键';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.username IS '管理员登录用户名（全局唯一）';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.password_hash IS 'Argon2id 密码哈希';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.display_name IS '管理员显示名称';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.is_active IS '账号是否启用（false 时禁止登录与续用会话）';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.last_login_at IS '最近一次成功登录时间';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN admin_users.updated_at IS '更新时间';
--> statement-breakpoint
COMMENT ON TABLE admin_sessions IS '运营后台管理员会话表';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.id IS '会话主键';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.admin_user_id IS '所属管理员 ID';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.token_hash IS '会话 Cookie 令牌的 SHA-256 摘要（唯一索引）';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.expires_at IS '会话过期时间';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.revoked_at IS '主动退出或撤销时间';
--> statement-breakpoint
COMMENT ON COLUMN admin_sessions.created_at IS '会话创建时间';
--> statement-breakpoint
COMMENT ON TABLE plating_assets IS '动态摆盘公共素材目录表（白盘、纹理与完整盘）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.id IS '素材主键';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.code IS '业务唯一编码（兼容 iOS vessels.json 的 id 字段）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.kind IS '素材分类：plain_plate（纯盘）/ texture（纹理）/ complete_plate（完整盘）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.name IS '素材中文名称';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.name_en IS '素材英文名称（可选）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.status IS '发布状态：published（已发布）/ retired（软下架，保留 OSS 图供历史食记回显）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.sort_order IS '展示排序值（升序排列，越小越靠前）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.object_key IS '主图对象存储键';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.image_url IS '主图公开访问地址';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.thumb_object_key IS '缩略图对象存储键（可选）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.thumb_url IS '缩略图公开访问地址（可选）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.sha256 IS '主图内容 SHA-256 十六进制摘要';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.mime_type IS '主图 MIME 类型';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.byte_size IS '主图文件字节数';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.width IS '主图像素宽度';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.height IS '主图像素高度';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.meta_json IS '扩展元数据 JSON（如 iOS 摆盘几何与风格属性）';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.created_by IS '创建该素材的管理员 ID';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.retired_at IS '最近一次软下架时间';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.updated_at IS '更新时间';
--> statement-breakpoint
COMMENT ON TABLE user_daily_activity IS 'C 端用户每日活跃记录表（按 Asia/Shanghai 自然日去重）';
--> statement-breakpoint
COMMENT ON COLUMN user_daily_activity.user_id IS '所属 C 端用户 ID';
--> statement-breakpoint
COMMENT ON COLUMN user_daily_activity.active_date IS 'Asia/Shanghai 自然日（YYYY-MM-DD）';
--> statement-breakpoint
COMMENT ON COLUMN user_daily_activity.first_seen_at IS '当日首次活跃时间';
--> statement-breakpoint
COMMENT ON COLUMN user_daily_activity.last_seen_at IS '当日最近一次活跃时间';
--> statement-breakpoint
COMMENT ON COLUMN user_daily_activity.last_source IS '当日最近一次活跃来源：login / refresh / api';
