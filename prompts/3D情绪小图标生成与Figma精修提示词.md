# 3D 情绪小图标生成与 Figma 精修提示词

适用于「有谱（YouPu）」iOS 设计系统中 **10% 情绪微立体小图标层**（菜谱分类 10 枚 + 灶单阶段 3 枚）的完整生产流程：**AI 生成统一偏胖体态的高清 3D 透明 PNG → Figma 无损标准化精修与倍图导出 → 拖入 Xcode `Assets.xcassets`**。

> 说明：本文件为设计资产生产提示词，不打包进 iOS App 运行时 Bundle。90% 导航/工具图标仍沿用 `PikaIconKit` 单色线性矢量。

---

## 一、体态与视觉基准

1. **统一偏胖敦实体态（Plump & Compact）**：
   - 在 `20×20pt` 光学安全区内，长宽比越接近 `1:1.15–1:1.25` 的紧凑体态，小尺寸有效像素占比越大、识别度越高；
   - 天生圆胖物体（汤锅、甜品、主食）保持饱满微鼓；天生细长物体（大白菜、调味瓶、饮料杯、厨具）统一做矮胖微缩化（Stubby & Plump），压缩极端长宽比并减少细碎褶皱，确保横向并排时视觉体量一致。
2. **统一相机与材质**：
   - 机位：前四分之三视角略向右转（`+25° yaw`，`20°` 俯角），不对称主体统一朝右；
   - 质感：超顺滑蛋壳丝缎微立体（Satin-Matte 3D Eggshell），无噪点颗粒、无塑料反光、无底影；
   - 配色：仅使用物体自身天然色，降饱和并微加暖温，适配极净纯白 `#FFFFFF` 画布与焙茶胡桃棕 `#57463A` 品牌色。
3. **跨图一致性技巧**：
   - 首选先生成并挑出 1 枚最满意的标杆图（如偏胖圆润的大白菜），后续所有图标将该图设为 **Style Reference / Image Reference（垫图参考）**，可显著锁定整套的胖瘦比例、视角与蛋壳光泽。

---

## 二、AI 生图提示词（锁定偏胖敦实体态）

使用时将方括号 `[Chinese cabbage]` 替换为目标物体英文名即可：

```text
A single isolated minimalist modern tactile 3D miniature UI icon of ONE single [Chinese cabbage], inspired by Airbnb 2025 refined 3D UI icons.
Strict single-entity rule: depict ONLY ONE singular standalone [Chinese cabbage] — strictly NO bowl, NO plate, NO saucer, NO dish, NO basket, NO container, NO cutting board, NO base, NO assortment, NO multiple varieties, NO garnishes, NO extra herbs, and NO secondary items.
Form & proportions: intentionally plump, chubby, stubby miniature toy-like proportions; compact widened silhouette close to a 1:1.15–1:1.25 bounding box ratio with shortened height, fuller rounded belly, thick soft edges, and simplified minimal folds (never realistic elongated botanical or tall slender proportions); instantly legible at 20pt–24pt mobile UI size.
Orientation & camera: strictly consistent studio camera, front three-quarter view angled slightly to the right (+25 degrees yaw, 20 degrees elevation from above); asymmetrical subjects facing or leaning cleanly toward the right, never facing left.
Surface & color grading: ultra-smooth satin-matte 3D eggshell finish with a gentle soft specular sheen and subtle rim light, completely smooth surface with zero grainy noise; use ONLY the subject's own natural colors softened into a harmonized low-saturation warm culinary tone (never add bowls, boards, or leaves to introduce extra colors).
Composition & background: 1:1 square icon composition, centered with generous 15% margin, soft diffused top-left studio lighting, floating cleanly in mid-air with ZERO ground shadow, NO drop shadow, NO contact shadow underneath, isolated on a fully transparent background (clean alpha PNG).
Strictly no elongated shape, no skinny or slender proportions, no overly intricate fine wrinkles, no fake checkerboard grid pattern, no shadows outside the object silhouette, no rough clay texture, no speckles, no heavy grain, no glossy cheap plastic, no outlines, no text, ultra-clean C4D Octane smooth satin render.
```

---

## 三、Figma 无损标准化精修与导出提示词（仅小图标）

拿到 AI 生成的高清透明 3D PNG 后，在 Figma 中按以下规则做标准化精修与倍图导出：

```text
请基于我提供的 AI 生成高清透明 3D PNG 小图标，按 iOS 图标规范在 Figma 中做「无损标准化精修与导出打包」，严格遵守以下 5 条规则：

1. 【严禁重绘与转矢量】
   必须原样保留原始 3D 位图（PNG）的全部表面纹理、蛋壳丝缎高光与立体光影，绝对不要做 Image Trace、矢量描摹或扁平化重画。

2. 【严格锁定 24×24pt 画布与光学居中】
   - 只做小图标规格：为每枚图标建立严格 **24×24pt**、无背景填充（透明底）的 Component Frame（严禁建 120×120pt 或导出 240×240px 等大图尺寸）；
   - 画布四周内缩 2pt 留出 **20×20pt** 光学安全区，主体按视觉重心严格居中（饱满造型贴近 20×20pt，细长/斜向造型可微调至 21×21pt），确保所有图标横向并排时视觉体量一致、重心齐平；
   - 主体图层不透明度保持 **100%**（实心区 Alpha = 255，不整体调淡）。

3. 【彻底清除外沿脏线与毛边】
   - 必须检查并裁切/遮罩去掉 AI 原图最外圈可能残留的 1px 半透明边框线、直角细线、角点杂像素与底部杂散灰影；
   - 保证 24×24pt 画布最外圈 2pt 安全边距内 **100% 纯净透明（Alpha = 0）**，边缘锐利干净无白边（defringe），在 16pt–20pt 小尺寸下轮廓清晰可辨。

4. 【非破坏性统一调色】
   仅使用 Figma 原生 Image Fill 调节参数（Saturation / Temperature / Contrast / Exposure）拉齐整套图标的色温、明度与饱和度，使所有图标统一在「低饱和、温润、蛋壳柔光、适配极净纯白 #FFFFFF 画布与焙茶胡桃棕 #57463A 品牌色」的同一视觉家族里（如偏艳的绿叶适当降 10%–15% 饱和度、微加暖温），严禁用不透明色块破坏 3D 质感。

5. 【双底板 1:1 验收 + 严格倍图导出】
   - 在纯白 #FFFFFF 与浅灰 #F4F4F3 两块预览底板上，以 1:1 真实 16pt / 20pt / 24pt 尺寸横向并排验收体量、边缘净度与色温（预览底板仅作检视，不参与导出）；
   - 最终必须导出**去掉背景填充的纯透明背景（带 Alpha 通道）PNG**，且只按以下精确像素导出：
     • `@2x`：严格 **48×48px**
     • `@3x`：严格 **72×72px**
   - 文件名严格沿用规范资产名（如 `icon_expressive_category_all@2x.png` / `@3x.png`），导出后可直接拖入 Xcode Assets.xcassets。
```

---

## 四、规范资产命名清单（对齐 `QiShiIcon.swift`）

每枚需导出 `@2x`（`48×48px`）与 `@3x`（`72×72px`）两份透明 PNG，拖入 `YouPu/Resources/Assets.xcassets` 后自动生效：

| 业务场景 | `QiShiIcon` 枚举 | 规范资产名（`Assets.xcassets`） |
| :--- | :--- | :--- |
| 菜谱分类 · 全部 | `.categoryAll` | `icon_expressive_category_all` |
| 菜谱分类 · 菜肴 | `.categoryDish` | `icon_expressive_category_dish` |
| 菜谱分类 · 主食 | `.categoryStaple` | `icon_expressive_category_staple` |
| 菜谱分类 · 汤羹 | `.categorySoup` | `icon_expressive_category_soup` |
| 菜谱分类 · 小吃 | `.categorySnack` | `icon_expressive_category_snack` |
| 菜谱分类 · 甜品 | `.categoryDessert` | `icon_expressive_category_dessert` |
| 菜谱分类 · 饮品 | `.categoryDrink` | `icon_expressive_category_drink` |
| 菜谱分类 · 酱料调味 | `.categoryCondiment` | `icon_expressive_category_condiment` |
| 菜谱分类 · 备菜基础 | `.categoryPreparation` | `icon_expressive_category_preparation` |
| 菜谱分类 · 其他 | `.categoryOther` | `icon_expressive_category_other` |
| 灶单阶段 · 采购 | `.cookingListShop` | `icon_expressive_stage_shop` |
| 灶单阶段 · 备菜 | `.cookingListPrep` | `icon_expressive_stage_prep` |
| 灶单阶段 · 制作 | `.cookingListMake` | `icon_expressive_stage_make` |

---

## 五、交付快速自检

- **像素尺寸**：`@2x` 严格 `48×48px`、`@3x` 严格 `72×72px`（切勿导出 `240×240px` 空状态插画尺寸）。
- **透明通道**：四周外缘 2pt（`@2x` 为 4px、`@3x` 为 6px）内全部 `Alpha = 0`，无 1px 直角脏线或底部灰影；主体实心区 `Alpha = 255`。
- **视觉对齐**：13 枚图标在 `#FFFFFF` 与 `#F4F4F3` 上以 `20pt` 横向排成一行，胖瘦体量、重心高度、色温饱和度统一和谐。
