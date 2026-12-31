CREATE TABLE "plain_plates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"object_key" text NOT NULL,
	"image_url" text NOT NULL,
	"sha256" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"vessel_type" text DEFAULT 'plate' NOT NULL,
	"shape" text DEFAULT 'circle' NOT NULL,
	"inner_shape" text DEFAULT 'circle',
	"view_angle" text DEFAULT 'top' NOT NULL,
	"created_by" uuid,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plain_plates_code_unique" UNIQUE("code"),
	CONSTRAINT "plain_plates_status_check" CHECK ("plain_plates"."status" IN ('active','retired'))
);
--> statement-breakpoint
ALTER TABLE "plating_assets" ADD COLUMN "plain_plate_id" uuid;--> statement-breakpoint
ALTER TABLE "plain_plates" ADD CONSTRAINT "plain_plates_created_by_admin_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."admin_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plating_assets" ADD CONSTRAINT "plating_assets_plain_plate_id_plain_plates_id_fk" FOREIGN KEY ("plain_plate_id") REFERENCES "public"."plain_plates"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plating_assets_plain_plate_idx" ON "plating_assets" USING btree ("plain_plate_id");
--> statement-breakpoint
COMMENT ON TABLE plain_plates IS '器物共用的素盘底图与器型参数';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.id IS '素盘主键';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.code IS '唯一业务编码';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.name IS '素盘名称';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.status IS '启用或停用状态';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.sort_order IS '展示排序权重';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.object_key IS '素盘图存储键';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.image_url IS '素盘图访问地址';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.sha256 IS '素盘图内容摘要';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.mime_type IS '图片媒体类型';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.byte_size IS '图片字节数';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.width IS '图片像素宽度';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.height IS '图片像素高度';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.vessel_type IS '器皿类型';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.shape IS '外圈形状';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.inner_shape IS '内圈形状';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.view_angle IS '拍摄视角';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.created_by IS '创建管理员';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.retired_at IS '停用时间';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.created_at IS '创建时间';
--> statement-breakpoint
COMMENT ON COLUMN plain_plates.updated_at IS '最后更新时间';
--> statement-breakpoint
COMMENT ON COLUMN plating_assets.plain_plate_id IS '关联素盘，空值表示使用器物自带底图与参数';
