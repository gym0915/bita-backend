ALTER TABLE "ai_jobs" DROP CONSTRAINT "ai_jobs_job_type_check";--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD COLUMN "parent_job_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD COLUMN "parent_candidate_id" text;--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_parent_job_id_ai_jobs_id_fk" FOREIGN KEY ("parent_job_id") REFERENCES "public"."ai_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_jobs_parent_candidate_idx" ON "ai_jobs" USING btree ("parent_job_id","parent_candidate_id") WHERE "ai_jobs"."parent_job_id" IS NOT NULL AND "ai_jobs"."parent_candidate_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_job_type_check" CHECK ("ai_jobs"."job_type" IN ('recipe_generate', 'recipe_triage', 'meal_image_analysis', 'plating_recognition', 'recipe_nutrition', 'meal_edit'));--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."parent_job_id" IS '父分诊任务 ID，由分诊任务派发的子任务填写';--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."parent_candidate_id" IS '父分诊任务中的候选 ID，用于防止重复派发';
