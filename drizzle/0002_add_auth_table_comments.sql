-- 为账号与会话相关表及字段补充中文注释，便于在 DBeaver 等工具中直接查看

COMMENT ON TABLE "users" IS '内部账号表：代表平台唯一用户，所有业务数据均关联此表的 id';
COMMENT ON COLUMN "users"."id" IS '稳定内部用户 ID（UUID 主键）';
COMMENT ON COLUMN "users"."display_name" IS '非敏感展示名，用于客户端界面显示';
COMMENT ON COLUMN "users"."status" IS '账号状态：active 正常、disabled 停用、deleted 已注销';
COMMENT ON COLUMN "users"."session_version" IS '账号级会话版本号（为 Story 1.3 单设备接管并发控制预留）';
COMMENT ON COLUMN "users"."deleted_at" IS '账号注销时间（为 Sprint 6 账号删除与异步清理预留，NULL 表示未注销）';
COMMENT ON COLUMN "users"."created_at" IS '账号创建时间';
COMMENT ON COLUMN "users"."updated_at" IS '账号更新时间';

COMMENT ON TABLE "user_identities" IS '登录方式表：记录用户绑定的各种登录凭证（开发账号、Apple 登录等）';
COMMENT ON COLUMN "user_identities"."id" IS '登录身份记录 ID（UUID 主键）';
COMMENT ON COLUMN "user_identities"."user_id" IS '关联的内部用户 ID（外键 -> users.id）';
COMMENT ON COLUMN "user_identities"."provider" IS '登录方式类型：dev_password 开发密码账号、apple 正式 Apple 登录';
COMMENT ON COLUMN "user_identities"."provider_subject" IS '该登录方式下的唯一标识（开发期为测试账号名，Apple 登录为 sub）';
COMMENT ON COLUMN "user_identities"."password_hash" IS '密码哈希值（仅 dev_password 使用 Argon2id 保存，严禁存明文）';
COMMENT ON COLUMN "user_identities"."created_at" IS '身份绑定创建时间';
COMMENT ON COLUMN "user_identities"."updated_at" IS '身份绑定更新时间';

COMMENT ON TABLE "refresh_sessions" IS '登录会话表：记录活跃与已撤销的设备会话，支持服务端主动踢下线';
COMMENT ON COLUMN "refresh_sessions"."id" IS '会话 ID（即 JWT 中的 sid 和接口返回的 sessionId）';
COMMENT ON COLUMN "refresh_sessions"."user_id" IS '会话所属的内部用户 ID（外键 -> users.id）';
COMMENT ON COLUMN "refresh_sessions"."installation_id" IS '客户端应用安装标识（UUID），用于区分同一设备还是其他设备';
COMMENT ON COLUMN "refresh_sessions"."refresh_token_hash" IS '当前有效 Refresh Token 的 SHA-256 单向摘要（不存明文）';
COMMENT ON COLUMN "refresh_sessions"."expires_at" IS '当前 Refresh Token 过期时间（默认签发或刷新起 30 天）';
COMMENT ON COLUMN "refresh_sessions"."revoked_at" IS '会话撤销时间（NULL 表示未撤销，有值表示已失效）';
COMMENT ON COLUMN "refresh_sessions"."revoked_reason" IS '会话撤销原因：logout 主动退出、token_reuse 旧令牌重放保护、takeover 被接管';
COMMENT ON COLUMN "refresh_sessions"."last_refreshed_at" IS '最近一次成功刷新令牌的时间';
COMMENT ON COLUMN "refresh_sessions"."created_at" IS '会话创建时间';

COMMENT ON TABLE "rotated_refresh_tokens" IS '已轮换旧令牌表：记录已作废的旧 Refresh Token 摘要，用于检测重放并吊销整条会话';
COMMENT ON COLUMN "rotated_refresh_tokens"."token_hash" IS '已被轮换作废的旧 Refresh Token 的 SHA-256 摘要（主键）';
COMMENT ON COLUMN "rotated_refresh_tokens"."session_id" IS '该旧令牌原本归属的会话 ID（外键 -> refresh_sessions.id）';
COMMENT ON COLUMN "rotated_refresh_tokens"."rotated_at" IS '该旧令牌被轮换作废的时间';
