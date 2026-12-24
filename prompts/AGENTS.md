# prompts/
> L2 | Parent: /AGENTS.md

recipe-structuring-prompt-v1.3.0.md: 食谱整理提示词真源（步骤前置、精简冗余字段、支持【确定菜名】透传）。Worker 读取原文标题之前的指令。
recipe-structuring-prompt-v1.2.1.md: 保留食谱整理历史版本。
recipe-structuring-prompt-v1.2.0.md: 保留食谱整理历史版本。
recipe-triage-prompt-v1.0.0.md: 食谱入谱一阶段分诊、拆菜与去噪提示词真源。Worker 读取原文标题之前的指令。

food-image-nutrition-prompt-v1.2.1.md: 为视觉模型定义食物、食材与初始营养输出。
object-recognition-and-plating-prompt-v1.1.0.md: 为视觉模型定义摆盘坐标与结果语言。
recipe-data-nutrition-prompt-v1.0.2.md: 为文本模型定义食谱营养估算和食材角色（历史版本）。
recipe-data-nutrition-prompt-v1.0.3.md: 为文本模型定义精简版食谱营养估算和食材角色（历史版本）。
recipe-data-nutrition-prompt-v1.1.0.md: 为文本模型定义重量与营养解耦、单一归属口径且合并数组的精简版食谱营养估算和食材角色（当前版本，名称分类回填与总重总营养均由后端自动处理）。
recipe-data-nutrition-prompt-v1.0.1.md: 保留食谱营养历史版本。

food-edit-prompt-v1.0.2.md: 定义食记编辑边界、注入拒绝和结构化输出。

food-image-nutrition-prompt-v1.2.0.md: 保留图片营养历史版本。
recipe-data-nutrition-prompt-v1.0.0.md: 保留食谱营养历史版本。
food-edit-prompt-v1.0.1.md: 保留食记编辑历史版本。

01食物分类.md ~ 10_emoji规范.md: 公共字典与规则模块（含 `ingredient_role` 食材角色），供 `render_prompt.py` 注入模板。
templates/: 主提示词模板目录，含 `{{dict:...}}` 与 `{{module:...}}` 占位符。
render_prompt.py: 校验公共模块并一键合并渲染到各正式提示词 `.md` 文件。
prompt-studio/: 本地提示词调试与模块合并工作台（原 `recipe-v26`），通过 `start_local.py` 启动。

[PROTOCOL]: Update this header on change, then check AGENTS.md
