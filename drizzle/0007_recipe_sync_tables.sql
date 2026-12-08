-- [INPUT]: 使用账号表和食谱表。
-- [OUTPUT]: 添加同步序号、空盘样式种子和变更幂等表。
-- [POS]: 约束账号内同步序号和幂等键。提供增量拉取索引。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE "public"."sync_mutations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_mutation_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"resulting_revision" integer NOT NULL,
	"resulting_sync_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_mutations_entity_type_check" CHECK ("sync_mutations"."entity_type" IN ('recipe')),
	CONSTRAINT "sync_mutations_operation_check" CHECK ("sync_mutations"."operation" IN ('upsert', 'delete')),
	CONSTRAINT "sync_mutations_resulting_revision_check" CHECK ("sync_mutations"."resulting_revision" >= 1),
	CONSTRAINT "sync_mutations_resulting_sync_seq_check" CHECK ("sync_mutations"."resulting_sync_seq" >= 1)
);
--> statement-breakpoint
ALTER TABLE "public"."recipes" ADD COLUMN "sync_seq" bigint NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."recipes" ADD COLUMN "plate_seed_id" uuid;
--> statement-breakpoint
ALTER TABLE "public"."users" ADD COLUMN "last_sync_seq" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."sync_mutations" ADD CONSTRAINT "sync_mutations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "sync_mutations_user_client_mutation_idx" ON "public"."sync_mutations" USING btree ("user_id","client_mutation_id");
--> statement-breakpoint
CREATE INDEX "sync_mutations_user_entity_created_idx" ON "public"."sync_mutations" USING btree ("user_id","entity_type","entity_id","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_user_sync_seq_idx" ON "public"."recipes" USING btree ("user_id","sync_seq");
--> statement-breakpoint
ALTER TABLE "public"."recipes" ADD CONSTRAINT "recipes_sync_seq_check" CHECK ("recipes"."sync_seq" >= 1);
--> statement-breakpoint
ALTER TABLE "public"."users" ADD CONSTRAINT "users_last_sync_seq_check" CHECK ("users"."last_sync_seq" >= 0);
--> statement-breakpoint
COMMENT ON COLUMN "public"."users"."last_sync_seq" IS '账号内已分配的最新同步游标序号，从 0 单调递增';
--> statement-breakpoint
COMMENT ON COLUMN "public"."recipes"."sync_seq" IS '账号内单调递增的同步变更序号，用于增量拉取游标';
--> statement-breakpoint
COMMENT ON COLUMN "public"."recipes"."plate_seed_id" IS '无实拍图时的空盘展示样式种子 ID，用于多端保持一致视觉';
--> statement-breakpoint
COMMENT ON TABLE "public"."sync_mutations" IS '客户端同步变更的幂等去重记录表，用于弱网重发时返回原结果并预留多实体扩展';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."id" IS '同步幂等记录的唯一标识';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."user_id" IS '发起本次变更的账号 ID，用于按账号严格隔离';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."client_mutation_id" IS '客户端为单次变更生成的幂等键';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."entity_type" IS '同步实体类型，当前仅支持 recipe，预留多实体扩展';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."entity_id" IS '被变更实体的唯一标识，不设单表外键以支持多实体扩展';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."operation" IS '同步操作类型，upsert 表示新建或更新，delete 表示软删除';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."resulting_revision" IS '本次变更生效后实体对应的最新版本号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."resulting_sync_seq" IS '本次变更分配到的账号内同步游标序号';
--> statement-breakpoint
COMMENT ON COLUMN "public"."sync_mutations"."created_at" IS '幂等记录创建时间';
