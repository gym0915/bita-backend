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
        "name": "食谱结构化 v1.3.1",
        "template": TEMPLATES_DIR / "recipe-structuring-prompt-v1.3.1.template.md",
        "out": PROMPTS_DIR / "recipe-structuring-prompt-v1.3.1.md",
        "profile": "recipe",
        "header": False,
        "compact": True,
    },
    "image": {
        "name": "图片与食物分析 v1.3.4",
        "template": TEMPLATES_DIR / "food-image-nutrition-prompt-v1.3.4.template.md",
        "out": PROMPTS_DIR / "food-image-nutrition-prompt-v1.3.4.md",
        "profile": "image",
        "header": False,
    },
    "nutrition": {
        "name": "食谱食记营养分析 v1.2.2",
        "template": TEMPLATES_DIR / "recipe-data-nutrition-prompt-v1.2.2.template.md",
        "out": PROMPTS_DIR / "recipe-data-nutrition-prompt-v1.2.2.md",
        "profile": "nutrition",
        "header": False,
    },
    "edit": {
        "name": "食记对话修改 v1.2.0",
        "template": TEMPLATES_DIR / "food-edit-prompt-v1.2.0.template.md",
        "out": PROMPTS_DIR / "food-edit-prompt-v1.2.0.md",
        "profile": "edit",
        "header": False,
    },
}

STRUCTURED = {
    "ingredient_category": "**分类表：**",
    "ingredient_role":     "**角色表：**",
    "cooking_method":      "**烹饪方式表：**",
    "unit":                "**单位表：**",
    "recipe_tab":          "**分类表：**",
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


def dict_entries(bid, body):
    heading = STRUCTURED[bid]
    before_rules, separator, _ = body.partition(RULES_H)
    if not separator or heading not in before_rules or EXAMPLES_H in before_rules:
        raise ValueError(f"[{bid}] 缺少字典标题或判定规则，或顺序错误")
    content = before_rules.split(heading, 1)[1].strip()
    if content.startswith("|"):
        return [(clean(row[0]), row[1]) for row in table_rows(content)]
    entries = []
    for line in content.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r"- `([a-z_]+)`（([^：]+)：.+）", line.strip())
        if not match:
            raise ValueError(f"[{bid}] 无效字典条目：{line}")
        entries.append(match.groups())
    return entries


def check_dict(bid, body):
    codes = [code for code, _ in dict_entries(bid, body)]
    if not codes or not all(codes) or len(codes) != len(set(codes)):
        raise ValueError(f"[{bid}] 编码为空或重复")
    examples = table_rows(body.partition(EXAMPLES_H)[2])
    bad = [clean(r[1]) for r in examples if clean(r[1]) not in codes]
    if bad:
        raise ValueError(f"[{bid}] 判例里有不在表中的编码：{bad}")
    return set(codes)


def compact_dict(bid, body):
    return " / ".join(f"`{code}`({label})" for code, label in dict_entries(bid, body))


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
                    if "category" in food:
                        raise ValueError(f"[{key}] 示例食物不应包含已移除的 category 字段：{food.get('name')}")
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
        valid_ops = {
            "scale_food",
            "mark_uneaten",
            "delete_item",
            "rename_item",
            "update_item",
            "add_food",
            "add_ingredient",
        }
        n_ex, n_added_roles = 0, 0
        in_fence = False
        for line in out.splitlines():
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if not in_fence and line.startswith("{") and line.rstrip().endswith("}"):
                obj = json.loads(line)
                if "ops" not in obj:
                    continue
                n_ex += 1
                for op in obj["ops"]:
                    kind = op.get("op")
                    if kind not in valid_ops:
                        raise ValueError(f"[{key}] 示例包含未知 op：{kind}")
                    if kind == "add_food":
                        food = op.get("food") or {}
                        if "category" in food or "id" in food or "is_deleted" in food:
                            raise ValueError(f"[{key}] add_food 示例食物包含禁止字段：{food.get('name')}")
                        for ing in food.get("ingredients", []):
                            if "id" in ing or "is_deleted" in ing:
                                raise ValueError(f"[{key}] add_food 示例食材包含禁止字段：{ing.get('name')}")
                            if ing.get("role") not in codes["ingredient_role"]:
                                raise ValueError(f"[{key}] add_food 示例食材 role 不在字典中：{ing.get('name')} -> {ing.get('role')}")
                            n_added_roles += 1
                    elif kind == "add_ingredient":
                        ing = op.get("ingredient") or {}
                        if "id" in ing or "is_deleted" in ing:
                            raise ValueError(f"[{key}] add_ingredient 示例食材包含禁止字段：{ing.get('name')}")
                        if ing.get("role") not in codes["ingredient_role"]:
                            raise ValueError(f"[{key}] add_ingredient 示例食材 role 不在字典中：{ing.get('name')} -> {ing.get('role')}")
                        n_added_roles += 1
        if n_ex == 0:
            raise ValueError(f"[{key}] 未找到食记修改 Patch JSON 示例")
        if n_added_roles == 0:
            raise ValueError(f"[{key}] 示例缺少新增食材的 role 校验样本")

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
    ap = argparse.ArgumentParser(description="渲染并校验 4 份主提示词")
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
