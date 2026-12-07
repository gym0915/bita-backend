CREATE TABLE "session_takeovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"installation_id" text NOT NULL,
	"target_session_id" uuid NOT NULL,
	"expected_session_version" integer NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session_takeovers" ADD CONSTRAINT "session_takeovers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "session_takeovers" ADD CONSTRAINT "session_takeovers_target_session_id_refresh_sessions_id_fk" FOREIGN KEY ("target_session_id") REFERENCES "public"."refresh_sessions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "session_takeovers_token_hash_idx" ON "session_takeovers" USING btree ("token_hash");
--> statement-breakpoint
CREATE INDEX "session_takeovers_user_installation_consumed_idx" ON "session_takeovers" USING btree ("user_id","installation_id","consumed_at");
--> statement-breakpoint
-- 锁定会话表，避免清理期间写入新的未撤销会话。
LOCK TABLE "refresh_sessions" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
WITH ranked_sessions AS (
  SELECT id, expires_at,
    row_number() OVER (
      PARTITION BY user_id
      ORDER BY (expires_at > now()) DESC, created_at DESC, id DESC
    ) AS position,
    count(*) OVER (PARTITION BY user_id) AS session_count
  FROM refresh_sessions
  WHERE revoked_at IS NULL
)
UPDATE refresh_sessions AS session
SET revoked_at = now(), revoked_reason = 'migration_dedup'
FROM ranked_sessions AS ranked
WHERE session.id = ranked.id
  AND ranked.session_count > 1
  AND (ranked.position > 1 OR ranked.expires_at <= now());
--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_sessions_one_active_per_user_idx" ON "refresh_sessions" USING btree ("user_id") WHERE "refresh_sessions"."revoked_at" IS NULL;
--> statement-breakpoint
COMMENT ON TABLE "session_takeovers" IS '设备接管凭证表，保存绑定账号、安装标识和目标会话的一次性凭证';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."id" IS '接管凭证记录 ID';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."user_id" IS '接管凭证所属的内部账号 ID';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."installation_id" IS '发起接管的应用安装标识';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."target_session_id" IS '凭证签发时的活跃会话 ID';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."expected_session_version" IS '凭证签发时的账号会话版本号';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."token_hash" IS '接管令牌的 SHA-256 单向摘要';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."expires_at" IS '接管凭证失效时间';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."consumed_at" IS '凭证消费或作废时间，NULL 表示尚未消费';
--> statement-breakpoint
COMMENT ON COLUMN "session_takeovers"."created_at" IS '接管凭证创建时间';
--> statement-breakpoint
COMMENT ON TABLE "refresh_sessions" IS '设备会话表，每个账号最多一条未撤销会话';
--> statement-breakpoint
COMMENT ON COLUMN "refresh_sessions"."revoked_at" IS '会话撤销时间，NULL 表示未撤销，是否活跃还取决于令牌有效期';
--> statement-breakpoint
COMMENT ON COLUMN "refresh_sessions"."revoked_reason" IS '会话撤销原因：logout 主动退出、token_reuse 旧令牌重放、takeover 被接管、relogin 同设备重登、expired 过期归档、migration_dedup 迁移去重';
--> statement-breakpoint
COMMENT ON COLUMN "users"."session_version" IS '账号会话版本号，签发新会话或主动撤销会话时递增，用于检测接管冲突';
--> statement-breakpoint
COMMENT ON INDEX "refresh_sessions_one_active_per_user_idx" IS '每个账号最多保留一条未撤销会话';
