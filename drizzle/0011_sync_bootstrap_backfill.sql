-- [INPUT]: 使用食谱与食记表的账号、日期和删除字段。
-- [OUTPUT]: 创建活跃食谱与食记的倒序部分索引。
-- [POS]: PostgreSQL 使用索引定位首屏数据和历史回填边界。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE INDEX "meals_user_active_local_date_id_idx"
  ON "meals" ("user_id", "meal_local_date" DESC, "meal_date" DESC, "id" DESC)
  WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "recipes_user_active_updated_id_idx"
  ON "recipes" ("user_id", "updated_at" DESC, "id" DESC)
  WHERE "deleted_at" IS NULL;
--> statement-breakpoint
COMMENT ON INDEX "meals_user_active_local_date_id_idx" IS '食记首屏引导、按日直达与倒序游标回填部分索引（仅活跃记录）';
--> statement-breakpoint
COMMENT ON INDEX "recipes_user_active_updated_id_idx" IS '食谱首屏引导与倒序游标回填部分索引（仅活跃记录）';
