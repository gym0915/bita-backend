-- [INPUT]: 使用现有账号、食记、AI 任务和营养契约。
-- [OUTPUT]: 回填食记日历归属，建立营养快照和编辑历史，扩展 AI 任务目标与结果。
-- [POS]: 连接食记与当前快照，约束活跃版本，记录表和字段的中文语义。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE "public"."meal_edits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meal_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_job_id" uuid,
	"instruction_text" text NOT NULL,
	"follow_up_context_json" jsonb,
	"status" text DEFAULT 'running' NOT NULL,
	"base_snapshot_id" uuid NOT NULL,
	"result_snapshot_id" uuid,
	"response_json" jsonb,
	"error_code" text,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meal_edits_instruction_text_check" CHECK (length(trim("meal_edits"."instruction_text")) > 0),
	CONSTRAINT "meal_edits_status_check" CHECK ("meal_edits"."status" IN ('running', 'succeeded', 'unchanged', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "public"."meal_nutrition_analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meal_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"previous_snapshot_id" uuid,
	"source_job_id" uuid,
	"format_version" integer DEFAULT 1 NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"energy_kcal" double precision,
	"protein_g" double precision,
	"fat_g" double precision,
	"carbs_g" double precision,
	"fiber_g" double precision,
	"provider" text,
	"model_name" text,
	"prompt_version" text,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meal_nutrition_analyses_version_check" CHECK ("meal_nutrition_analyses"."version" >= 1),
	CONSTRAINT "meal_nutrition_analyses_format_version_check" CHECK ("meal_nutrition_analyses"."format_version" >= 1),
	CONSTRAINT "meal_nutrition_analyses_energy_kcal_check" CHECK ("meal_nutrition_analyses"."energy_kcal" IS NULL OR "meal_nutrition_analyses"."energy_kcal" >= 0),
	CONSTRAINT "meal_nutrition_analyses_protein_g_check" CHECK ("meal_nutrition_analyses"."protein_g" IS NULL OR "meal_nutrition_analyses"."protein_g" >= 0),
	CONSTRAINT "meal_nutrition_analyses_fat_g_check" CHECK ("meal_nutrition_analyses"."fat_g" IS NULL OR "meal_nutrition_analyses"."fat_g" >= 0),
	CONSTRAINT "meal_nutrition_analyses_carbs_g_check" CHECK ("meal_nutrition_analyses"."carbs_g" IS NULL OR "meal_nutrition_analyses"."carbs_g" >= 0),
	CONSTRAINT "meal_nutrition_analyses_fiber_g_check" CHECK ("meal_nutrition_analyses"."fiber_g" IS NULL OR "meal_nutrition_analyses"."fiber_g" >= 0)
);
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ADD COLUMN "target_entity_type" text;
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ADD COLUMN "target_entity_id" uuid;
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ADD COLUMN "result_payload" jsonb;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "meal_local_date" text;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "meal_timezone" text;
--> statement-breakpoint
UPDATE "public"."meals"
SET "meal_local_date" = to_char("meal_date" AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD'),
    "meal_timezone" = 'Asia/Shanghai';
--> statement-breakpoint
ALTER TABLE "public"."meals"
  ALTER COLUMN "meal_local_date" SET NOT NULL,
  ALTER COLUMN "meal_timezone" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "photo_taken_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "current_snapshot_id" uuid;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "edible" boolean;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "initial_summary" text;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "image_recognition_status" text;
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD COLUMN "initial_input_json" jsonb;
--> statement-breakpoint
ALTER TABLE "public"."meal_edits" ADD CONSTRAINT "meal_edits_meal_id_meals_id_fk" FOREIGN KEY ("meal_id") REFERENCES "public"."meals"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_edits" ADD CONSTRAINT "meal_edits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_edits" ADD CONSTRAINT "meal_edits_source_job_id_ai_jobs_id_fk" FOREIGN KEY ("source_job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_edits" ADD CONSTRAINT "meal_edits_base_snapshot_id_meal_nutrition_analyses_id_fk" FOREIGN KEY ("base_snapshot_id") REFERENCES "public"."meal_nutrition_analyses"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_edits" ADD CONSTRAINT "meal_edits_result_snapshot_id_meal_nutrition_analyses_id_fk" FOREIGN KEY ("result_snapshot_id") REFERENCES "public"."meal_nutrition_analyses"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_nutrition_analyses" ADD CONSTRAINT "meal_nutrition_analyses_meal_id_meals_id_fk" FOREIGN KEY ("meal_id") REFERENCES "public"."meals"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_nutrition_analyses" ADD CONSTRAINT "meal_nutrition_analyses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_nutrition_analyses" ADD CONSTRAINT "meal_nutrition_analyses_source_job_id_ai_jobs_id_fk" FOREIGN KEY ("source_job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "public"."meal_nutrition_analyses" ADD CONSTRAINT "meal_nutrition_analyses_previous_snapshot_id_fk" FOREIGN KEY ("previous_snapshot_id") REFERENCES "public"."meal_nutrition_analyses"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "meal_edits_meal_created_idx" ON "public"."meal_edits" USING btree ("meal_id","created_at");
--> statement-breakpoint
CREATE INDEX "meal_edits_user_status_created_idx" ON "public"."meal_edits" USING btree ("user_id","status","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX "meal_nutrition_analyses_meal_active_version_idx" ON "public"."meal_nutrition_analyses" USING btree ("meal_id","version") WHERE "meal_nutrition_analyses"."deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "meal_nutrition_analyses_meal_created_idx" ON "public"."meal_nutrition_analyses" USING btree ("meal_id","created_at");
--> statement-breakpoint
CREATE INDEX "meal_nutrition_analyses_user_created_idx" ON "public"."meal_nutrition_analyses" USING btree ("user_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD CONSTRAINT "meals_current_snapshot_id_meal_nutrition_analyses_id_fk" FOREIGN KEY ("current_snapshot_id") REFERENCES "public"."meal_nutrition_analyses"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "ai_jobs_user_target_created_idx" ON "public"."ai_jobs" USING btree ("user_id","target_entity_type","target_entity_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX "meals_user_local_date_idx" ON "public"."meals" USING btree ("user_id","meal_local_date" DESC NULLS LAST);
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ADD CONSTRAINT "ai_jobs_job_type_check" CHECK ("ai_jobs"."job_type" IN ('recipe_generate', 'meal_image_analysis', 'plating_recognition', 'recipe_nutrition', 'meal_edit'));
--> statement-breakpoint
ALTER TABLE "public"."ai_jobs" ADD CONSTRAINT "ai_jobs_target_entity_type_check" CHECK ("ai_jobs"."target_entity_type" IS NULL OR "ai_jobs"."target_entity_type" IN ('recipe', 'meal'));
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD CONSTRAINT "meals_local_date_check" CHECK ("meals"."meal_local_date" ~ '^\d{4}-\d{2}-\d{2}$');
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD CONSTRAINT "meals_timezone_check" CHECK (length(trim("meals"."meal_timezone")) > 0);
--> statement-breakpoint
ALTER TABLE "public"."meals" ADD CONSTRAINT "meals_image_recognition_status_check" CHECK ("meals"."image_recognition_status" IS NULL OR "meals"."image_recognition_status" IN ('pending', 'analyzing', 'succeeded', 'failed'));
--> statement-breakpoint
COMMENT ON TABLE "public"."meals" IS '食记核心记录表，保存日历归属、图片摆盘、当前营养快照及增量同步版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."meal_date" IS '用户记录食记当时的精确时间戳（带时区）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."title" IS '食记展示标题，可由客户端修改或由服务端初始识别填入';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."meal_local_date" IS '用户选择的归属日期（YYYY-MM-DD），日历归属与饮食均衡统计按此固定，跨时区不漂移';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."meal_timezone" IS '记录食记当时设备所处的 IANA 时区标识，如 Asia/Shanghai';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."photo_taken_at" IS '从照片 EXIF 或相册元数据提取的照片真实拍摄时间戳，无元数据或食谱来源时为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."current_snapshot_id" IS '当前生效的营养分析快照 ID，仅由服务端 AI 任务或重置操作更新';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."edible" IS '识别判定的可食用标记：NULL 待识别、true 可食用、false 不可食用或跳过分析';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."initial_summary" IS '初始识别或食谱分析生成的简短总结，兼顾不可食用图展示与重置食记';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."image_recognition_status" IS '初始识别与营养分析状态：pending 待分析、analyzing 分析中、succeeded 已完成、failed 失败';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meals"."initial_input_json" IS '食谱转入食记时的冻结快照输入，用于溯源及失败后重跑食谱营养分析';
--> statement-breakpoint
COMMENT ON TABLE "public"."meal_nutrition_analyses" IS '食记版本化营养分析快照表，由服务端 AI 任务权威写入并提取五项营养统计列，客户端只读不可直接修改';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."id" IS '营养分析快照唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."meal_id" IS '所属食记 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."user_id" IS '所属账号 ID，用于按账号隔离查询与周报统计';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."version" IS '快照版本号，1 为初始分析，对话修改依次递增';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."previous_snapshot_id" IS '上一版本快照 ID，初始版本为 NULL';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."source_job_id" IS '产出该快照的服务端 AI 任务 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."format_version" IS '快照 JSON 结构版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."snapshot_json" IS '完整食记营养快照（含餐名、总结、食物与食材明细、克重与五项营养）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."energy_kcal" IS '服务端汇总的有效摄入总热量（千卡），供趋势与周报统计';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."protein_g" IS '服务端汇总的有效摄入蛋白质（克）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."fat_g" IS '服务端汇总的有效摄入脂肪（克）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."carbs_g" IS '服务端汇总的有效摄入碳水化合物（克）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."fiber_g" IS '服务端汇总的有效摄入膳食纤维（克）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."provider" IS '生成该快照的模型服务商标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."model_name" IS '生成该快照的实际模型名称';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."prompt_version" IS '生成该快照使用的提示词版本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."deleted_at" IS '软归档时间，重置食记时标记 v>1 修订版本失效';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_nutrition_analyses"."created_at" IS '快照创建时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."meal_edits" IS '食记对话修改历史表，记录用户自然语言修改指令、上下文、执行状态与前后营养快照关联';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."id" IS '对话修改记录唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."meal_id" IS '所属食记 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."user_id" IS '所属账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."source_job_id" IS '关联的服务端对话修改任务 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."instruction_text" IS '用户输入的自然语言修改指令';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."follow_up_context_json" IS '上一轮追问上下文（previousMessage 与 question）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."status" IS '修改状态：running 处理中、succeeded 已生效、unchanged 无变更或追问、failed 失败';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."base_snapshot_id" IS '本次修改所基于的营养快照 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."result_snapshot_id" IS '修改生效后产出的新营养快照 ID，unchanged 或 failed 时为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."response_json" IS '模型校验通过后的结构化响应（changes、unresolved、summary）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."error_code" IS '失败时的脱敏错误码';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."deleted_at" IS '软归档时间，重置食记时标记失效';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."created_at" IS '指令提交时间';
--> statement-breakpoint
COMMENT ON COLUMN "public"."meal_edits"."updated_at" IS '记录最近更新时间';
--> statement-breakpoint
COMMENT ON TABLE "public"."ai_jobs" IS '后台 AI 任务表，保存任务输入、目标实体、执行状态、重试链及结构化结果';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."job_type" IS '任务类型：recipe_generate 入谱、meal_image_analysis 食记图片分析、plating_recognition 摆盘识别、recipe_nutrition 食谱营养分析、meal_edit 食记对话修改';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."input_payload" IS '按任务类型存储的输入 JSON，入谱任务包含原始食谱文本';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."result_recipe_id" IS '入谱任务成功后生成的食谱 ID，其他任务为空';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."target_entity_type" IS '任务关联的目标业务实体类型（meal 或 recipe）';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."target_entity_id" IS '任务关联的目标业务实体 ID';
--> statement-breakpoint
COMMENT ON COLUMN "public"."ai_jobs"."result_payload" IS '非食谱类任务产出的结构化结果摘要（如摆盘坐标、分析快照 ID、修改记录 ID）';
--> statement-breakpoint
COMMENT ON CONSTRAINT "ai_jobs_job_type_check" ON "public"."ai_jobs" IS '约束服务端支持的 AI 任务类型';
