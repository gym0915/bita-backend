-- [INPUT]: 使用食记表 meals。
-- [OUTPUT]: 添加食记洞洞墙摆放位置与旋转角度 JSON 字段及中文注释。
-- [POS]: 食记同步与前端洞洞墙共用空间布局坐标。
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
ALTER TABLE "meals" ADD COLUMN "wall_placement_json" jsonb;
--> statement-breakpoint
COMMENT ON COLUMN "meals"."wall_placement_json" IS '食记在洞洞墙上的摆放位置与旋转角度 JSON（x 为相对墙宽水平中心比例 0..1，y 为相对墙宽垂直中心比例 0..20，angle 为旋转角度 -180..180）';