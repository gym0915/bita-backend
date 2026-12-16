ALTER TABLE "ai_jobs" ADD COLUMN "progress_stage" text;
COMMENT ON COLUMN "ai_jobs"."progress_stage" IS '任务实时处理阶段，用于客户端展示伪流式整理进度';
