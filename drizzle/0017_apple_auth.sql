ALTER TABLE "user_identities" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "email_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "is_private_email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_provider_check" CHECK ("user_identities"."provider" IN ('dev_password', 'apple'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_status_check" CHECK ("users"."status" IN ('active', 'deleting', 'deleted'));--> statement-breakpoint
COMMENT ON TABLE users IS '用户账号、显示名称及会话与同步状态';--> statement-breakpoint
COMMENT ON TABLE user_identities IS '用户的登录身份及提供方返回的邮箱信息';--> statement-breakpoint
COMMENT ON COLUMN user_identities.email IS '身份提供方返回的邮箱，可为 Apple 隐私中继邮箱';--> statement-breakpoint
COMMENT ON COLUMN user_identities.email_verified IS '身份提供方是否已验证邮箱';--> statement-breakpoint
COMMENT ON COLUMN user_identities.is_private_email IS '是否使用 Apple 隐藏邮件地址';--> statement-breakpoint
COMMENT ON COLUMN user_identities.provider IS '登录提供方，dev_password 为开发密码，apple 为 Apple 登录';--> statement-breakpoint
COMMENT ON COLUMN users.status IS '账号状态，active 正常，deleting 注销中，deleted 已注销';--> statement-breakpoint
COMMENT ON CONSTRAINT users_status_check ON users IS '账号状态限于正常、注销中和已注销';--> statement-breakpoint
COMMENT ON CONSTRAINT user_identities_provider_check ON user_identities IS '身份提供方限于开发密码和 Apple 登录';
