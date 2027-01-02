# prompts/
> L2 | Parent: /AGENTS.md

recipe-structuring-prompt-v1.3.1.md: 当前食谱整理提示词。明确分次用量、估算标记和计时规则，使用番茄蛋汤示范。
recipe-structuring-prompt-v1.3.0.md: 历史版本（步骤前置、精简冗余字段、支持【确定菜名】透传）。Worker 读取原文标题之前的指令。
recipe-structuring-prompt-v1.2.1.md: 保留食谱整理历史版本。
recipe-structuring-prompt-v1.2.0.md: 保留食谱整理历史版本。
recipe-triage-prompt-v1.0.0.md: 历史版本。
recipe-triage-prompt-v1.1.0.md: 逐道判断整理复杂度。 食谱入谱一阶段分诊、拆菜与去噪提示词真源。Worker 读取原文标题之前的指令。

food-image-nutrition-prompt-v2.0.1.md: 在 v2.0.0 基础上区分包装商品品名与店铺/品牌名，要求视觉形态与印刷文字交叉验证。
food-image-nutrition-prompt-v2.0.0.md: 输出整份估值和食材每 100g 宏量，保留包装标签。
recipe-data-nutrition-prompt-v2.0.1.md: 移除输入占位符实现静态指令与动态输入分离，按食材短序号输出保留净重和每 100g 宏量。
recipe-data-nutrition-prompt-v2.0.0.md: 按食材短序号输出保留净重和每 100g 宏量。
food-edit-prompt-v2.0.0.md: 按短编号输出编辑意图，新增项提供每 100g 宏量。
food-edit-prompt-v2.0.1.md: 在 v2.0.0 基础上约束杯型/规格/份数变化必须使用 scale_food 同步缩放克重。
food-edit-prompt-v2.2.0.md: 纠错更换品类强制 delete_item + add_food 并联动 meal_name，移除输入占位符实现静态指令与动态输入分离。
food-edit-prompt-v2.1.0.md: 结构化重构食记修改提示词，补齐歧义追问示例与规格缩放强约束。
food-image-nutrition-prompt-v1.3.4.md: 识图使用紧凑字典和三组示范，跳过时输出画面摘要和原因。
food-image-nutrition-prompt-v1.3.3.md: 历史版本。 移除食物大类字段，保留食物 emoji 与 18 项食材分类字典。
food-image-nutrition-prompt-v1.3.2.md: 历史版本（未计入时返回可见细节和原因）。
food-image-nutrition-prompt-v1.3.1.md: 先排除保健品，再识别包装食品，标签优先，默认一份或常规单次食用量。
food-image-nutrition-prompt-v1.3.0.md: 图片识别，输出可利用碳水及可选的包装能量原文，服务端换算能量。
recipe-data-nutrition-prompt-v1.2.2.md: 按精简快照估算整道食谱营养，按输入顺序返回食材短序号。
recipe-data-nutrition-prompt-v1.2.1.md: 移除食谱冻结输入食物大类字段，按食材输出四项营养与角色，服务端换算能量。
recipe-data-nutrition-prompt-v1.2.0.md: 历史版本（食谱按食材输出四项营养，服务端换算能量）。
food-edit-prompt-v1.2.0.md: 食记对话修改提示词。使用 F1/I1 短编号输入和 7 类 Patch ops 输出，不含 UUID。
food-edit-prompt-v1.1.3.md: 历史版本（移除快照食物层大类字段，仅保留食材大类与角色）。
food-edit-prompt-v1.1.2.md: 历史版本（支持从空食记补录，固定规则前置）。
food-edit-prompt-v1.1.1.md: 排除保健品，保留普通食品编辑。
food-edit-prompt-v1.1.0.md: 修改实际摄入量，服务端重算能量。
food-image-nutrition-prompt-v1.2.1.md: 为视觉模型定义食物、食材与初始营养输出。
object-recognition-and-plating-prompt-v1.2.1.md: 当前摆盘提示词，放宽已装盘烤肉/火锅生肉可摆盘，定义摆盘坐标与负提示点。
object-recognition-and-plating-prompt-v1.2.0.md: 历史版本（去重精简保留全部规则）。
object-recognition-and-plating-prompt-v1.1.1.md: 历史版本（移除多语言参数）。
object-recognition-and-plating-prompt-v1.1.0.md: 历史版本（含 language 多语言参数，为视觉模型定义摆盘坐标与结果语言）。
recipe-data-nutrition-prompt-v1.0.2.md: 为文本模型定义食谱营养估算和食材角色（历史版本）。
recipe-data-nutrition-prompt-v1.0.3.md: 为文本模型定义精简版食谱营养估算和食材角色（历史版本）。
recipe-data-nutrition-prompt-v1.1.0.md: 为文本模型定义重量与营养解耦、单一归属口径且合并数组的精简版食谱营养估算和食材角色（历史版本，名称分类回填与总重总营养均由后端自动处理）。
recipe-data-nutrition-prompt-v1.0.1.md: 保留食谱营养历史版本。

food-edit-prompt-v1.0.2.md: 定义食记编辑边界、注入拒绝和结构化输出。

food-image-nutrition-prompt-v1.2.0.md: 保留图片营养历史版本。
recipe-data-nutrition-prompt-v1.0.0.md: 保留食谱营养历史版本。
food-edit-prompt-v1.0.1.md: 保留食记编辑历史版本。

食材分类-v1.3.md、烹饪方式-v1.3.md、食材角色-v1.1.md 与其余公共模块（01/05/06/08/10）：公共字典与规则模块（`01食物分类.md` 保留未注入；其余含 `ingredient_category`、`ingredient_role`、`recipe_tab`、`cooking_method`、`unit_image`、`emoji_rules` 供 `render_prompt.py` 注入模板）。
templates/: 主提示词模板目录，含 `{{dict:...}}` 与 `{{module:...}}` 占位符。
render_prompt.py: 校验公共模块并一键合并渲染到各正式提示词 `.md` 文件。
prompt-studio/: 本地提示词调试与模块合并工作台（原 `recipe-v26`），通过 `start_local.py` 启动。

[PROTOCOL]: Update this header on change, then check AGENTS.md
