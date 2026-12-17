-- [INPUT]: 使用 AI 任务表的状态、创建时间和开始执行时间字段。
-- [OUTPUT]: 创建排队超时与僵尸处理中任务扫描部分索引及中文注释。
-- [POS]: API 定时扫盘与懒判定通过部分索引扫描超时活跃任务。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE INDEX "ai_jobs_queued_created_idx" ON "ai_jobs" USING btree ("created_at") WHERE "ai_jobs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "ai_jobs_processing_started_idx" ON "ai_jobs" USING btree ("started_at") WHERE "ai_jobs"."status" = 'processing';--> statement-breakpoint
COMMENT ON INDEX "ai_jobs_queued_created_idx" IS 'AI 任务排队超时扫描部分索引（仅 queued 状态按创建时间）';--> statement-breakpoint
COMMENT ON INDEX "ai_jobs_processing_started_idx" IS 'AI 任务僵尸处理超时扫描部分索引（仅 processing 状态按开始时间）';
