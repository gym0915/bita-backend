ALTER TABLE "meal_nutrition_analyses" ADD COLUMN "client_request_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "meal_nutrition_analyses_user_client_request_idx" ON "meal_nutrition_analyses" USING btree ("user_id","client_request_id") WHERE "meal_nutrition_analyses"."client_request_id" IS NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN meal_nutrition_analyses.client_request_id IS '手动编辑幂等请求编号：客户端调用 manual-edit 生成的 UUIDv4，用于同账号弱网重试去重；手动编辑快照非空，AI 任务快照为 NULL';--> statement-breakpoint
COMMENT ON COLUMN meal_nutrition_analyses.format_version IS '营养快照格式版本：1=旧版结构，2=每100g宏量基准结构（含 nutritionPer100g 与 residualNutrition）';--> statement-breakpoint
COMMENT ON COLUMN meal_nutrition_analyses.provider IS '营养结果来源方：deepseek / qwen / mock（AI 模型生成），manual（用户手动分量编辑生成），或 NULL';--> statement-breakpoint
COMMENT ON COLUMN meal_nutrition_analyses.snapshot_json IS '食记营养快照明细 JSON（format_version=2 含食物与食材级 nutritionPer100g、食物级 residualNutrition 及当前食用克重与营养）';
