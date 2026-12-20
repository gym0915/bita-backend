ALTER TABLE "ai_jobs" ADD COLUMN "trace_id" text;--> statement-breakpoint
COMMENT ON COLUMN "ai_jobs"."trace_id" IS '全链路追踪请求 ID（对应 HTTP X-Request-Id），串联 API 接单、Worker 消费、模型调用与推送日志';
