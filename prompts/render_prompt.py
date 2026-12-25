#!/usr/bin/env python3
"""将公共字典/模块（<!-- BEGIN:ID -->...<!-- END:ID -->）注入到 4 份主提示词模板中，并做一致性校验。

用法：
  python3 render_prompt.py --all
  python3 render_prompt.py --target recipe|image|nutrition|edit
"""
# [INPUT]: 读取公共模块和四份提示词模板。
# [OUTPUT]: 提供模块扫描、校验和提示词渲染函数及命令行入口。
# [POS]: prompts 的合并核心，供工作台与命令行调用。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
import argparse, glob, json, os, re, sys
from pathlib import Path

PROMPTS_DIR = Path(__file__).resolve().parent
TEMPLATES_DIR = PROMPTS_DIR / "templates"

TARGETS = {
    "recipe": {
        "name": "菜谱结构化 v1.3.1",
        "template": TEMPLATES_DIR / "recipe-structuring-prompt-v1.3.1.template.md",
        "out": PROMPTS_DIR / "recipe-structuring-prompt-v1.3.1.md",
        "profile": "recipe",
        "header": False,
        "compact": True,
    },
    "image": {
        "name": "图片与食物分析 v1.3.2",
        "template": TEMPLATES_DIR / "food-image-nutrition-prompt-v1.3.2.template.md",
        "out": PROMPTS_DIR / "food-image-nutrition-prompt-v1.3.2.md",
        "profile": "image",
        "header": True,
    },
    "nutrition": {
        "name": "食谱食记营养分析 v1.2.0",
        "template": TEMPLATES_DIR / "recipe-data-nutrition-prompt-v1.2.0.template.md",
        "out": PROMPTS_DIR / "recipe-data-nutrition-prompt-v1.2.0.md",
        "profile": "nutrition",
        "header": False,
    },
    "edit": {
        "name": "食记对话修改 v1.1.2",
        "template": TEMPLATES_DIR / "food-edit-prompt-v1.1.2.template.md",
        "out": PROMPTS_DIR / "food-edit-prompt-v1.1.2.md",
        "profile": "edit",
        "header": False,
    },
}

STRUCTURED = {
    "food_category":       {"table": "**分类表：**",     "code_col": 1},
    "ingredient_category": {"table": "**分类表：**",     "code_col": 0},
    "ingredient_role":     {"table": "**角色表：**",     "code_col": 0},
    "cooking_method":      {"table": "**烹饪方式表：**", "code_col": 0},
    "unit":                {"table": "**单位表：**",     "code_col": 0},
    "recipe_tab":          {"table": "**分类表：**",     "code_col": 0},
}
RULES_H, EXAMPLES_H = "**判定规则：**", "**判例与示例：**"


def load_modules(directory=PROMPTS_DIR):
    """扫描目录下所有含 <!-- BEGIN:ID --> 的公共模块/字典文件。"""
    blocks, versions, files = {}, {}, []
    for path in sorted(Path(directory).glob("*.md")):
        text = path.read_text(encoding="utf-8")
        found = re.findall(r"<!-- BEGIN:(\w+) -->\n?(.*?)\n?<!-- END:\1 -->", text, re.S)
        if not found:
            continue
        m_ver = re.search(r"(?:字典|模块)版本：(v[\d.]+)", text)
        ver = m_ver.group(1) if m_ver else "未标版本"
        m_title = re.search(r"^#\s+(.+)$", text, re.M)
        title = m_title.group(1).strip() if m_title else path.stem
        ids = []
        for bid, body in found:
            if bid in blocks:
                raise ValueError(f"模块 ID 重复：{bid}（{path.name}）")
            blocks[bid] = body.strip()
            versions[bid] = ver
            ids.append(bid)
        files.append({
            "filename": path.name,
            "title": title,
            "version": ver,
            "block_ids": ids,
            "chars": len(text),
            "content": text,
        })
    return blocks, versions, files


def table_rows(text):
    rows = []
    for line in text.splitlines():
        if line.startswith("|") and not re.match(r"^\|[\s\-|]+\|$", line):
            rows.append([c.strip() for c in line.strip().strip("|").split("|")])
    return rows[1:]


def clean(code):
    return re.sub(r"[`\s]", "", code)


def check_dict(bid, body):
    spec = STRUCTURED[bid]
    heads = [spec["table"], RULES_H, EXAMPLES_H]
    pos = [body.find(h) for h in heads]
    if min(pos) < 0:
        raise ValueError(f"[{bid}] 缺少必需部分：{[h for h, p in zip(heads, pos) if p < 0]}")
    if pos != sorted(pos):
        raise ValueError(f"[{bid}] 三部分顺序应为：{heads}")
    table = table_rows(body[pos[0]:pos[1]])
    codes = [clean(r[spec["code_col"]]) for r in table]
    if len(codes) != len(set(codes)):
        raise ValueError(f"[{bid}] 表里有重复编码")
    examples = table_rows(body[pos[2]:])
    bad = [clean(r[1]) for r in examples if clean(r[1]) not in codes]
    if bad:
        raise ValueError(f"[{bid}] 判例里有不在表中的编码：{bad}")
    return set(codes)


def compact_dict(bid, body):
    spec = STRUCTURED[bid]
    pos_table = body.find(spec["table"])
    pos_rules = body.find(RULES_H)
    rows = table_rows(body[pos_table:pos_rules])
    col = spec["code_col"]
    label_col = 0 if col == 1 else 1
    items = [f"`{clean(r[col])}`({r[label_col]})" for r in rows]
    return " / ".join(items)


def render_target(key, write=True):
    cfg = TARGETS[key]
    blocks, versions, _ = load_modules()
    tpl = cfg["template"].read_text(encoding="utf-8")

    drefs = re.findall(r"\{\{dict:(\w+)\}\}", tpl)
    mrefs = re.findall(r"\{\{module:(\w+)\}\}", tpl)
    all_refs = drefs + mrefs
    missing = [r for r in all_refs if r not in blocks]
    if missing:
        raise ValueError(f"[{key}] 引用了不存在的模块/字典：{missing}")

    codes = {}
    for bid in all_refs:
        if bid in STRUCTURED:
            codes[bid] = check_dict(bid, blocks[bid])

    def render_ref(m):
        bid = m.group(1)
        if cfg.get("compact") and bid in STRUCTURED:
            return compact_dict(bid, blocks[bid])
        # 图片分析暂不接收补充剂，保留其他任务的公共字典。
        if key == "image":
            return re.sub(r"(?m)^\|[^\n]*`supplements`[^\n]*\n?", "", blocks[bid]).replace("水、保健品", "水")
        return blocks[bid]

    out = re.sub(r"\{\{(?:dict|module):(\w+)\}\}", render_ref, tpl)
    if re.search(r"\{\{(?:dict|module):|<!-- (?:BEGIN|END):", out):
        raise ValueError(f"[{key}] 渲染结果残留占位符或标记")

    # 校验示例 JSON
    if cfg["profile"] == "image":
        n_ex = 0
        in_fence = False
        for line in out.splitlines():
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if not in_fence and line.startswith('{"name":') and line.rstrip().endswith("}"):
                obj = json.loads(line)
                n_ex += 1
                for food in obj.get("foods", []):
                    if food["category"] not in codes["food_category"]:
                        raise ValueError(f"[{key}] 示例食物分类不在字典中：{food['category']}")
                    if food["cooking_method"] not in codes["cooking_method"]:
                        raise ValueError(f"[{key}] 示例烹饪方式不在字典中：{food['cooking_method']}")
                    for ing in food.get("ingredients", []):
                        if ing["category"] not in codes["ingredient_category"]:
                            raise ValueError(f"[{key}] 示例食材分类不在字典中：{ing['category']}")
                        if ing.get("role") not in codes["ingredient_role"]:
                            raise ValueError(f"[{key}] 示例食材角色不在字典中：{ing.get('role')}")
        if n_ex == 0:
            raise ValueError(f"[{key}] 未找到图片 JSON 示例")
    elif cfg["profile"] == "recipe":
        m = re.search(r"## 五、示范.*?```json\n(.*?)\n```", out, re.S)
        if not m:
            raise ValueError(f"[{key}] 未找到完整示范 JSON")
        obj = json.loads(m.group(1))
        if obj["category"] not in codes["recipe_tab"]:
            raise ValueError(f"[{key}] 示范顶层 category 不在字典中：{obj['category']}")
        for c in obj["cooking_methods"]:
            if c not in codes["cooking_method"]:
                raise ValueError(f"[{key}] 示范 cooking_methods 不在字典中：{c}")
        for ing in obj["ingredients"]:
            if ing["category"] not in codes["ingredient_category"]:
                raise ValueError(f"[{key}] 示范食材 category 不在字典中：{ing['category']}")
            if ing.get("role") not in codes["ingredient_role"]:
                raise ValueError(f"[{key}] 示范食材 role 不在字典中：{ing.get('role')}")
    elif cfg["profile"] == "nutrition":
        if out.count("{{meal_snapshot}}") != 1:
            raise ValueError(f"[{key}] 必须恰好包含 1 个 {{{{meal_snapshot}}}} 占位符")
    elif cfg["profile"] == "edit":
        for ph in ("{{snapshot}}", "{{message}}", "{{follow_up}}"):
            if out.count(ph) != 1:
                raise ValueError(f"[{key}] 必须恰好包含 1 个 {ph} 占位符")
        n_ex = 0
        for line in out.splitlines():
            if (line.startswith('{"name":') or line.startswith('{"snapshot":')) and line.rstrip().endswith("}"):
                obj = json.loads(line)
                snap = obj["snapshot"] if "snapshot" in obj else obj
                n_ex += 1
                for food in snap.get("foods", []):
                    for ing in food.get("ingredients", []):
                        if ing.get("role") not in codes["ingredient_role"]:
                            raise ValueError(f"[{key}] 示例食材 role 不在字典中：{ing.get('name')} -> {ing.get('role')}")
        if n_ex == 0:
            raise ValueError(f"[{key}] 未找到食记修改 JSON 示例")

    if cfg.get("header"):
        info = "；".join(f"{r} {versions[r]}" for r in all_refs)
        out = f"<!-- 渲染自 {cfg['template'].name}；字典、模块版本：{info} -->\n" + out

    if write:
        cfg["out"].write_text(out, encoding="utf-8")

    return {
        "key": key,
        "name": cfg["name"],
        "out": cfg["out"].name,
        "refs": [{"id": r, "version": versions[r]} for r in all_refs],
        "chars": len(out),
        "lines": len(out.splitlines()),
        "content": out,
    }


def main():
    ap = argparse.ArgumentParser(description="渲染并校验 4 份有谱主提示词")
    ap.add_argument("--all", action="store_true", help="渲染全部 4 份提示词")
    ap.add_argument("--target", choices=list(TARGETS.keys()), help="仅渲染指定提示词")
    args = ap.parse_args()
    keys = list(TARGETS.keys()) if (args.all or not args.target) else [args.target]
    for k in keys:
        res = render_target(k, write=True)
        refs_str = ", ".join(f"{r['id']}({r['version']})" for r in res["refs"]) or "无"
        print(f"✔ {res['name']} -> {res['out']} ({res['lines']} 行, {res['chars']} 字符) | 模块: {refs_str}")


if __name__ == "__main__":
    main()
