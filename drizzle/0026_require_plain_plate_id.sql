DELETE FROM "plating_assets" WHERE "plain_plate_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "plating_assets" ALTER COLUMN "plain_plate_id" SET NOT NULL;
--> statement-breakpoint
COMMENT ON COLUMN "plating_assets"."plain_plate_id" IS '器物所属素盘的必填外键，引用期间限制删除素盘';
