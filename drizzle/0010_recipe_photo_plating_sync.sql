-- [INPUT]: 使用食谱表。
-- [OUTPUT]: 添加食谱摆盘状态与待生成贴纸框。
-- [POS]: 食谱保存摆盘参数。媒体引用保存图片绑定。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
ALTER TABLE "recipes" ADD COLUMN "plating_json" jsonb;
--> statement-breakpoint
ALTER TABLE "recipes" ADD COLUMN "pending_sticker_bounds_json" jsonb;
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."plating_json" IS '食谱摆盘状态 JSON（盘子、可食部分位移缩放角度、前景角色与资产 ID、可摆盘识别结果）';
--> statement-breakpoint
COMMENT ON COLUMN "recipes"."pending_sticker_bounds_json" IS '食谱待生成贴纸的归一化边界框 JSON（x、y、width、height，范围 0 到 1）';
