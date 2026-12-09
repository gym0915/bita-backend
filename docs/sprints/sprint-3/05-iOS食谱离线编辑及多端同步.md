# Story 3.5：iOS 食谱离线编辑及多端同步

状态：已完成（开发、自动化测试、Release 构建与双设备真机联调验收全部通过）。依赖：Story 3.3、Story 2.4。后续：Story 3.6。

## 用户故事

作为 iPhone 用户，我希望我在一台设备上对食谱做的新建、修改和删除，即使离线也能先保存在本机，联网后在后台自动静默同步到服务端，并在第二台设备切换登录后看到完全一致的食谱库；同时我可以在设置页随时确认本机与云端是否同步完毕。

## 现有基线核对（对齐 Sprint 1 & Sprint 2）

- **账号目录隔离（`AccountStorageLayout`）**：已有 `Accounts/<safeUserId>/pending-sync.json`（Sprint 1 已落盘验证），需将其占位结构 `PendingSyncRecord` 升级为真正的食谱待同步变更队列，并新增 `sync-cursor.json`。
- **本地模型版本字段**：目前 iOS `Recipe` / `RecipePersistencePayload` 尚无 `serverRevision: Int?`（JSON 编码扩展零 SwiftData Schema 迁移）；Sprint 2 的 `ServerRecipeMapper` 落库时需同步写入服务端返回的 `revision`。开发阶段升级时手动卸载重装 App 清理旧本地缓存，不背老数据版本补丁。
- **已确认产品决定（不可违背）**：
  1. 历史未归属本地数据不自动上传或删除；仅已登录账号产生的食谱编辑和删除进入待同步队列。
  2. 灶单（`CookingList`）与烹饪计时（`CookingCountdownStore`）定位为账号隔离的本机临时工作台，**不参与跨设备同步**；退出登录或被挤下线时继续统一取消计时。
  3. 被挤下线（`401 SESSION_REVOKED`）时停止上传并**保留未同步改动**（不删除 `pending-sync.json`，不自动覆盖服务端），等待用户重新登录后按约定处理。
  4. **时间源原则**：`createdAt`、`updatedAt`、`deletedAt` 等系统数据时间全部以服务端时间为准，客户端不上传本地时钟（未来仅食记用餐日期等业务展示时间由用户选择并走独立业务字段）。

## 实现范围

- **网络客户端与同步契约（`Core/Network/SyncAPI.swift`）**：
  - 复用共享 `BackendAPIClient`（同一 `SingleFlightTokenRefresher`），扩展 `SyncAPIProviding` 实现 `push(_:)` 与 `pull(cursor:limit:)`。
  - 遇到 `401 SESSION_REVOKED` 等失效码立即回调 `SessionCoordinator.handleSessionInvalidated()`。
- **本地版本与待同步队列（`Core/Data/`）**：
  - `Recipe` 与 `RecipePersistencePayload` 新增可选 `serverRevision: Int?`（免迁移），`ServerRecipeMapper` 在 AI 入谱与 Sync Pull 落库时均写入 `revision`，并补齐 `Recipe → RecipeDraft` 反向映射与前置校验。
  - 升级 `Accounts/<safeUserId>/pending-sync.json` 存储食谱（更新/软删除）的有序变更，每条带稳定 `clientMutationId: UUID`、`baseRevision: Int` 与基准快照 `baseSnapshot`（用于字段级三路合并）；对尚未发出的同食谱连续编辑/删除在队尾自动合并。
  - 新增 `Accounts/<safeUserId>/sync-cursor.json` 保存当前账号拉取游标（仅在本地落库成功后推进游标）。
- **同步协调器（`SyncCoordinator`）**：
  - 编排 **Push → Pull 循环**（单飞防重入、飞行中记录保护）：
    - 触发时机：登录后首次挂载主界面、App 回到前台（`scenePhase == .active`）、网络从离线恢复为在线（复用 `SessionCoordinator` 的 `NWPathMonitor`）、本地发生食谱编辑/换盘面/删除后（400ms 防抖）、设置页手动点击「开始同步」。
    - **静默自动冲突解决（零弹窗）**：严格遵循「删除绝对优先（不复活）→ 两边都改时按字段三路合并保留互不干扰的修改 → 同一字段撞车按服务端接收顺序由本次上传覆盖」。
    - **单条异常隔离**：入队前先做完整格式校验；若批量 Push 仍返回 `400 VALIDATION_ERROR`，自动拆单条隔离异常记录，绝不阻塞其他正常改动。
    - **合并拉取保护本地未迁图片与盘面**：Pull 合并服务端食谱时，若本地已存在同 `id` 食谱，保留本机已有的照片与摆盘字段（Sprint 4 才迁图片），且服务端 `plateSeedId == nil` 时保留本机 `plateSeedID`，绝不洗掉本地照片或跳变盘面。
    - 收到软删除墓碑时，删除本地食谱记录并刷新食谱库（如本机灶单恰好引用该食谱，保持现有本机删食谱联动规则一致）。
- **静默同步与设置页状态展示**：
  - 食谱库主界面平时零打扰，不展示顶部同步条或“待同步”文案；仅在处于「未同步」状态时，首页导航栏右侧**设置按钮显示红色徽标（小红点）**，同步完毕自动消隐。
  - 设置页常驻「数据同步」行：展示「已同步（食谱和食记等数据与云端一致）」或「未同步（食谱或者食记可能有未同步的数据）」+「开始同步」按钮；手动同步失败时弹出轻提示 Toast，保持「未同步」状态。
  - 收口 Sprint 1 `#if DEBUG` 的旧假队列验证区，升级为真实同步游标/队列诊断与重置游标重拉工具。
- **退出与被挤下线收口**：
  - `ActiveAccountScope.close()` 立即取消进行中的 Push/Pull 任务与防抖定时器；**保留** `pending-sync.json` 与 `sync-cursor.json` 在该账号目录下，不删除、不串号给其他账号。

## 验收

1. 设备 A 完成食谱 AI 入谱、编辑与删除；设备 B 确认接管登录同一账号后，自动拉取并展示完全一致的食谱库（本机灶单不跨设备同步）。
2. 设备 A 飞行模式离线编辑/删除食谱，首页主列表无横幅打扰、导航栏右侧设置按钮亮起红色徽标，设置页显示「未同步」与「开始同步」；关闭飞行模式后后台自动静默同步成功，红点消隐且设置页显示「已同步」；离线状态下点击「开始同步」弹出失败轻提示 Toast 并维持「未同步」。
3. 模拟弱网重复推送同一 `clientMutationId` 不产生重复记录；模拟双端冲突（改不同字段自动三路合并保留、改同字段静默覆盖、一端删一端改删除绝对优先且不复活），全程零弹窗且最终双端一致。
4. 设备 A 离线修改后被设备 B 挤下线：A 联网后触发 `401 SESSION_REVOKED` 退回登录页，服务端未被旧会话篡改，本地未同步队列未丢失；切到账号 B 看不到账号 A 的任何食谱与队列；A 重新登录回账号 A 后按冲突规则自动同步收敛。

---

## 技术详细设计

> 以下为 Story 3.5 的技术详细设计，面向 iOS 客户端仓库（`/Users/steve/project/有谱/youpu-mobilesam-1206/youpu-mobilesam/youpu/YouPu`），对接后端 Story 3.3 已上线的 `POST /api/v1/sync/push` 与 `GET /api/v1/sync/pull`（**后端零接口改动**），作为编码与 Story 3.6 双设备联调验收的唯一依据。

### 1. 本次拍板的设计约定

1. **系统数据时间 vs 业务展示时间**：
   - `createdAt`、`updatedAt`、`deletedAt` 全部由服务端数据库 `now()` 产生（已在 [schema.ts](../../../src/db/schema.ts) 与 [sync-repository.ts](../../../src/repositories/sync-repository.ts) 强制落地，`POST /api/v1/sync/push` 不接收任何时间戳字段）。
   - 前端仅将服务端返回时间按本地时区格式化展示，不信任、不上传手机本地时钟做同步裁决。
2. **零弹窗静默冲突解决（删除绝对优先 + 三路合并 + 同块覆盖）**：
   - **删除绝对优先（不复活）**：
     - 本地 `upsert` 遇服务端 `conflict(deletedAt != null)` → 放弃本地修改、清队列并删除本地食谱（同步联动清理本机灶单引用）。
     - 本地 `delete` 遇服务端 `conflict(deletedAt == null)` → 自动采用 `serverRecord.revision` 重推 `delete`，确保服务端软删除落地，另一端随后同步删除。
     - 本地 `delete` 遇服务端已软删除 → 后端直接返回 `applied`，本地静默清队列。
   - **两边都改（`upsert` 遇 `conflict(deletedAt == null)`）**：
     - 先用 `Base`（本地动手修改前快照）、`Local`（本机最新快照）、`Server`（`serverRecord` 最新快照）做**字段级三路合并**：不同字段的改动全部保留合并，仅当**同一字段**两边均相对 `Base` 变化（或合并结果破坏“食材/工具引用步骤名”结构一致性）时，按服务端接收顺序由后上传的 `Local` 覆盖，随后以 `serverRecord.revision` + 新 `clientMutationId` 自动重推。
3. **静默同步与 UI 极简收口**：
   - 食谱库主界面不放顶部提示条或“待同步”文案，平时无感自动静默同步。
   - 仅当处于「未同步」状态时，首页导航栏右侧**设置按钮显示红色徽标（小红点）**；同步完成后红点自动消失。
   - 设置页常驻「数据同步」行：
     - **已同步**：文案「食谱和食记等数据与云端一致」。
     - **未同步**：文案「食谱或者食记可能有未同步的数据」+「开始同步」按钮。
     - **手动同步失败**：弹出轻提示 Toast，状态维持「未同步」。
   - `#if DEBUG` 移除 Sprint 1 占位假记录追加按钮，改为展示真实 `syncCursor`、待同步条数与「重置游标重新全量拉取」调试入口。
4. **离线连续编辑队列合并（仅合并尚未发出的 `queued` 记录）**：
   - `upsert` + `upsert` → 合并为 1 条 `upsert`（保留最早的 `baseRevision` 与 `baseSnapshot`，更新 `latestSnapshot` 与新 `clientMutationId`）。
   - `upsert(baseRevision == 0)` + `delete` → 直接抵消移出队列，不发请求。
   - `upsert(baseRevision > 0)` + `delete` → 合并为 1 条 `delete`（保留最早的 `baseRevision`，清空快照，生成新 `clientMutationId`）。
   - 正在请求中（in-flight）的记录不可原地篡改，新改动排在其后，待飞行请求回包成功后再自动刷新 `baseRevision` 与 `baseSnapshot`。
5. **前置校验 + 单条异常隔离**：
   - 食谱保存入队前先经 `RecipeDraft.validated()` 校验，保证结构合法。
   - 若整批 Push 仍返回 `400 VALIDATION_ERROR` 且批次 `> 1`，自动降级为单条逐个试探，仅将真正异常的那 1 条标为 `.failed` 隔离，其余正常食谱照常同步，绝不卡死队列。
   - 遇到 `rejected(not_found)` 时：`delete` 直接静默清队列；`upsert(baseRevision > 0)` 标为 `.failed` 避免静默丢数据。遇到 `rejected(entity_ownership_conflict)` 标为 `.failed`。
6. **开发阶段老数据清理**：
   - iOS 升级本版时手动卸载重装 App 后重新登录全量拉取，不编写 `serverRevision == nil` 历史缓存兼容补丁。

---

### 2. 分层架构与数据流

```mermaid
flowchart TB
    subgraph UI["UI 层（SwiftUI）"]
        Library["RecipeLibraryView\n(静默无横幅 / 仅设置按钮红点)"]
        Editor["RecipeEditView / RecipeDetailView\n(保存编辑 / 换盘面 / 删除)"]
        Settings["SettingsView\n(数据同步状态行 / 开始同步 / Toast / Debug 诊断)"]
        Root["RootView\n(启动 / 前台 / 联网恢复触发)"]
    end

    subgraph Coordinator["业务协调层"]
        Sync["SyncCoordinator\n(单飞 Push->Pull / 400ms 防抖 / 三路合并 / 单条隔离)"]
        Auth["SessionCoordinator\n(NWPathMonitor / 401 失效收口)"]
        Gen["RecipeGenerationCoordinator\n(AI 入谱落库写入 serverRevision)"]
    end

    subgraph Data["数据与网络层"]
        API["BackendAPIClient\n(共享 SingleFlightTokenRefresher + SyncAPIProviding)"]
        Queue["FileAccountPendingSyncStore\n(Accounts/<safeUserId>/pending-sync.json)"]
        Cursor["FileSyncCursorStore\n(Accounts/<safeUserId>/sync-cursor.json)"]
        Merger["RecipeThreeWayMerger\n(字段级三路合并 + 引用完整性兜底)"]
        Mapper["ServerRecipeMapper\n(Recipe <-> RecipeDraft 双向映射与校验)"]
        Repo["SwiftDataRecipeRepository\n(YouPuMobileSAM.store + 保护本地图片/盘面)"]
    end

    Editor --> Repo
    Editor --> Sync
    Library -. 观察 hasUnsyncedChanges .-> Sync
    Settings --> Sync
    Root --> Sync
    Gen --> Mapper
    Gen --> Repo

    Sync --> API
    Sync --> Queue
    Sync --> Cursor
    Sync --> Merger
    Sync --> Mapper
    Sync --> Repo
    Sync -. "401 失效通知 / 网络状态" .-> Auth
    Auth --> API
```

核心架构不变量：
- **唯一网络客户端**：`SyncCoordinator`、`RecipeGenerationCoordinator`、`SessionCoordinator` 共用 `AppDependencies` 构造的唯一 `BackendAPIClient` 实例与 `SingleFlightTokenRefresher`。
- **唯一网络监听器**：复用 `SessionCoordinator.isNetworkAvailable` 与 `.authenticated(isOffline:)` 状态切换，不新建 `NWPathMonitor`。
- **严格单账号物理隔离**：`pending-sync.json` 与 `sync-cursor.json` 均落在 `Accounts/<safeUserId>/`；`ActiveAccountScope.close()` 只取消内存任务、绝不删盘。

---

### 3. 网络契约层（新增 `Core/Network/SyncAPI.swift`）

对齐后端 [src/schemas/sync.ts](../../../src/schemas/sync.ts) 与 Story 3.3 契约，定义 `SyncAPIProviding: Sendable` 协议并由 `BackendAPIClient` 实现：

```swift
protocol SyncAPIProviding: Sendable {
    func push(
        _ request: SyncPushRequest,
        deadline: ContinuousClock.Instant
    ) async throws -> SyncPushResponse

    func pull(
        cursor: Int64,
        limit: Int,
        deadline: ContinuousClock.Instant
    ) async throws -> SyncPullResponse
}
```

#### 3.1 DTO 结构映射

| Swift DTO | 对应后端契约 | 关键字段与编码约定 |
| --- | --- | --- |
| `SyncEntityType` | `SYNC_ENTITY_TYPES` | `case recipe = "recipe"`（保留未来 `meal` 等扩展位） |
| `SyncOperation` | `SYNC_OPERATIONS` | `case upsert = "upsert"`、`case delete = "delete"` |
| `SyncPushMutationDTO` | `syncMutationSchema` | `clientMutationId: UUID`（小写 UUID 字符串）、`entityType`、`entityId: UUID`、`operation`、`baseRevision: Int`、`payload: RecipeDraft?`（`delete` 时省略不编码）、`plateSeedId: UUID?`（`upsert` 时编码，`delete` 时省略） |
| `SyncPushRequest` | `syncPushRequestSchema` | `mutations: [SyncPushMutationDTO]`（单批上限 `50`） |
| `SyncServerRecipeRecord` | `syncRecipeServerRecordSchema` | `revision: Int`、`syncSeq: Int64`、`updatedAt: Date`、`deletedAt: Date?`、`plateSeedId: UUID?`、`data: RecipeDraft?` |
| `SyncPushResultItem` | `syncPushResultItemSchema` | 按 `status` 解码：`applied(revision: Int, syncSeq: Int64)` / `conflict(serverRecord: SyncServerRecipeRecord)` / `rejected(reason: SyncRejectionReason)`，附带 `clientMutationId`、`entityType`、`entityId` |
| `SyncPushResponse` | `syncPushResponseSchema` | `results: [SyncPushResultItem]` |
| `SyncPullChange` | `syncPullChangeSchema` | `entityType`、`entityId: UUID`、`revision: Int`、`syncSeq: Int64`、`updatedAt: Date`、`deletedAt: Date?`、`plateSeedId: UUID?`、`data: RecipeDraft?` |
| `SyncPullResponse` | `syncPullResponseSchema` | `changes: [SyncPullChange]`、`nextCursor: Int64`、`hasMore: Bool` |

> **UUID 大小写约定**：Swift `UUID.uuidString` 默认大写，与后端 PostgreSQL 返回小写字符串在 `UUID(uuidString:)` 解码时大小写无关；编码发出时统一转 `.uuidString.lowercased()`，保持与 Story 2.4 `RecipeJobAPI` 一致。
> **超时预算**：单次 `push` 与 `pull` 默认 `deadline: .now + .seconds(20)`；`pull` 单页 `limit = 100`。

---

### 4. 本地存储、领域模型与双向映射

#### 4.1 `Recipe` 与 `RecipePersistencePayload`（免迁移扩展）

- [Recipe.swift](file:///Users/steve/project/有谱/youpu-mobilesam-1206/youpu-mobilesam/youpu/YouPu/Core/Domain/Recipe.swift) 新增：`var serverRevision: Int? = nil`。
- [RecipePersistenceModels.swift](file:///Users/steve/project/有谱/youpu-mobilesam-1206/youpu-mobilesam/youpu/YouPu/Core/Data/RecipePersistenceModels.swift) 的 `RecipePersistencePayload` 同步新增：`var serverRevision: Int? = nil`（自定义 `init(from:)` 用 `decodeIfPresent`，不改动 `RecipeSchemaV6`）。
- 仓库读取/保存时完整透传 `serverRevision`。

#### 4.2 `ServerRecipeMapper` 双向映射与本地保护（更新 `Core/Data/ServerRecipeMapper.swift`）

1. **服务端 → 本地 `Recipe`**：
   - AI 入谱入口（`BackendRecipeRecord`）：写入 `serverRevision = record.revision`。
   - Sync Pull 入口（`SyncPullChange`，当 `deletedAt == nil`）：
     - 校验 `data != nil` 且 `try data.validated()`；
     - 若本机已存在同 `id` 食谱 `existing`，执行**本地未迁字段保护合并**：
       - **保留本机已有照片与摆盘字段**（如本地封面图/原图/贴纸元数据，Sprint 4 才上云）；
       - **空盘样式保护**：`plateSeedID = change.plateSeedId ?? existing.plateSeedID`（防止 AI 入谱后服务端 `plate_seed_id` 尚为 `null` 时把本地刚绑定的盘面洗掉）；
       - 保留 `existing.createdAt`（新建本地记录时取 `change.updatedAt`），`updatedAt = change.updatedAt`，`serverRevision = change.revision`。
2. **本地 `Recipe` → 服务端 `RecipeSyncSnapshot`（`content: RecipeDraft` + `plateSeedID: UUID?`）**：
   - 将领域模型 `Recipe` 精确映射回 `RecipeDraft`（对齐后端 [src/schemas/recipe.ts](../../../src/schemas/recipe.ts) 全字段，包括 `servings`、`ingredients`、`preparation`、`steps`、`tips`、`time`、`equipment`、`tools`、`cuisine_tags`、`category`、`emoji`、`season`、`cooking_methods`、`difficulty`、`flavor`），并执行 `try draft.validated()` 校验结构与步骤引用完整性。

#### 4.3 账号隔离目录升级（`Core/Data/AccountDataIsolation.swift`）

在 `AccountStorageLayout` 中新增游标文件路径：

```swift
var syncCursor: URL { directory.appending(path: "sync-cursor.json") }
```

账号隔离目录最终形态：
```text
Application Support/Accounts/<safeUserId>/
├── YouPuMobileSAM.store
├── MealRecords-v4.store
├── MealImages/
├── RecipeImages/
├── active-recipe-jobs.json
├── pending-sync.json     # 升级为真实待同步变更队列
└── sync-cursor.json      # 新增：单账号增量拉取游标
```

#### 4.4 待同步队列存储升级（`Core/Data/AccountPendingSyncStore.swift`）

将 Sprint 1 占位结构 `PendingSyncRecord` 升级为真正的队列结构 `PendingSyncMutation: Codable, Equatable, Sendable`（版本化包裹 `PendingSyncQueueEnvelope(schemaVersion: 2, mutations: [...])`；若磁盘残留 Sprint 1 旧占位格式导致解码失败，按开发阶段决定直接视作空队列重建）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `UUID` | 本地队列项唯一 ID |
| `clientMutationId` | `UUID` | 推送给服务端的幂等键（每次合并/冲突重推时刷新，弱网重发保持不变） |
| `entityType` | `SyncEntityType` | 当前固定 `.recipe` |
| `entityId` | `UUID` | 食谱 ID |
| `operation` | `SyncOperation` | `.upsert` / `.delete` |
| `baseRevision` | `Int` | 本次变更基于的服务端版本号（新建为 `0`） |
| `baseSnapshot` | `RecipeSyncSnapshot?` | 首次编辑前本地持有的基准快照（用于字段级三路合并；新建/删除时为 `nil`） |
| `latestSnapshot` | `RecipeSyncSnapshot?` | 最新编辑快照（`upsert` 必填，`delete` 为 `nil`） |
| `state` | `PendingSyncMutationState` | `.queued`（待自动推送） / `.failed(code: String, message: String?)`（校验/权限隔离态，手动点「开始同步」可重试） |
| `conflictRetryCount` | `Int` | 冲突自动重推次数计数（上限 `3`，防止极端并发死循环） |

**队尾合并与飞行中保护算法**（`enqueue(operation:entityId:baseRevision:baseSnapshot:latestSnapshot:inFlightIDs:)`）：
1. 仅查找队列中 `entityId == target && !inFlightIDs.contains(item.id)` 的最后一条记录 `existing`：
   - **未找到（或同实体记录正在飞行中）**：追加一条新 `.queued` 记录。
   - **找到且 `existing.operation == .upsert` + 新操作为 `.upsert`**：
     - 原地更新 `existing`：保留最早的 `existing.baseRevision` 与 `existing.baseSnapshot`；更新 `latestSnapshot = newSnapshot`、`clientMutationId = UUID()`、`state = .queued`、`conflictRetryCount = 0`。
   - **找到且 `existing.operation == .upsert` + 新操作为 `.delete`**：
     - 若 `existing.baseRevision == 0`（离线新建尚未上传即删除）→ **直接移除 `existing`**（抵消，无需发请求）；
     - 若 `existing.baseRevision > 0` → 将 `existing` 转为 `.delete`（保留最早 `existing.baseRevision`，`baseSnapshot = nil`、`latestSnapshot = nil`、`clientMutationId = UUID()`、`state = .queued`、`conflictRetryCount = 0`）。
   - **找到且 `existing.operation == .delete` + 新操作为 `.delete`**：保持现状不动。
2. 每次变更后 `.atomic` 原子写盘，保证强杀 App 不损坏队列。

#### 4.5 游标存储（新增 `Core/Data/SyncCursorStore.swift`）

- 协议 `SyncCursorStoring: Sendable`：`loadCursor() throws -> Int64`（文件不存在返回 `0`）、`saveCursor(_ cursor: Int64) throws`（`.atomic` 原子写入）、`resetCursor() throws`（仅 Debug 诊断使用）。
- 提供 `FileSyncCursorStore(fileURL:)` 与 `InMemorySyncCursorStore` 两个实现。

---

### 5. 字段级三路合并器（新增 `Core/Data/RecipeThreeWayMerger.swift`）

独立纯函数组件，输入 `(base: RecipeSyncSnapshot?, local: RecipeSyncSnapshot, server: RecipeSyncSnapshot)`，输出合并后的 `RecipeSyncSnapshot`：

```swift
private func resolveField<T: Equatable>(base: T, local: T, server: T) -> T {
    if local == base { return server }   // 本地未改，保留服务端改动
    if server == base { return local }   // 服务端未改，保留本地改动
    if local == server { return local }  // 双端改法一致
    return local                         // 同字段撞车：后上传者（当前服务端时间更新）覆盖
}
```

逐字段合并清单（全覆盖 `RecipeDraft` 与 `plateSeedID`）：
- `name`、`servings`、`ingredients`、`preparation`、`steps`、`tips`、`time`、`equipment`、`tools`、`cuisineTags`、`category`、`emoji`、`season`、`cookingMethods`、`difficulty`、`flavor`、`plateSeedID`。

**结构完整性安全兜底**：
- 若 `base == nil` → 直接返回 `local`。
- 若三路合并产出 `merged`，立即调用 `try merged.content.validated()`（核验 `preparation` + `steps` 步骤名全局无重名，且 `ingredients / equipment / tools` 的 `uses[].at` 均命中有效步骤名）：
  - 校验通过 → 返回 `merged`；
  - 校验失败（典型场景：一端修改了步骤名，另一端在食材中新增了对旧步骤名的引用）→ 视为跨块语义撞车，回退返回 `local`（已通过前端保存校验，确保 100% 通过后端 `recipeContentSchema`）。

---

### 6. 同步协调器状态机（新增 `Core/Sync/SyncCoordinator.swift`）

`@Observable @MainActor final class SyncCoordinator` 统筹 Push、Pull、冲突自愈、单条隔离与 UI 状态发布：

```mermaid
flowchart TD
    Trigger["触发同步\n(启动 / 前台 / 联网 / 编辑400ms防抖 / 手动开始同步)"] --> Guard{"已登录且有网?"}
    Guard -->|离线| Offline["静默跳过\n(若是手动触发 -> 弹失败 Toast)"]
    Guard -->|在线| SingleFlight{"正在同步中?"}
    SingleFlight -->|是| MarkDirty["标记 needsAnotherPass = true\n直接返回"]
    SingleFlight -->|否| PushLoop["Push 阶段：取队头最多 50 条 queued\n(手动触发时同时将 failed 复位为 queued)"]

    PushLoop -->|队列空| PullLoop["Pull 阶段：按 syncCursor 分页拉取\n(limit = 100)"]
    PushLoop -->|有待推送| SendPush["POST /api/v1/sync/push"]

    SendPush -->|401 失效| Revoked["中止同步，保留本地队列与游标\n回调 SessionCoordinator.handleSessionInvalidated()"]
    SendPush -->|400 VALIDATION_ERROR| Isolate{"批次 > 1?"}
    Isolate -->|是| SplitOne["拆为单条逐个试探\n异常条标 failed，正常条照常提交"]
    Isolate -->|否| MarkFailed["当前条标 failed\n跳过继续后续条目"]
    SendPush -->|200 results| HandleResult["逐条处理 results"]

    HandleResult -->|applied| OnApplied["移除队列项；回写本地 serverRevision\n刷新同实体后续排队项的 baseRevision"]
    HandleResult -->|conflict| OnConflict{"服务端已删除?\n(deletedAt != null)"}
    OnConflict -->|是| DeleteWin1["删除优先：移除队列项\n删除本地食谱及灶单引用"]
    OnConflict -->|否| LocalOp{"本地是 delete?"}
    LocalOp -->|是| DeleteWin2["删除优先：更新 baseRevision 为 serverRevision\n换新 clientMutationId 重推 (<=3次)"]
    LocalOp -->|否| ThreeWay["三路合并(Base/Local/Server)\n更新本地快照与 baseRevision\n换新 clientMutationId 重推 (<=3次)"]
    HandleResult -->|rejected| OnRejected["not_found+delete -> 静默移除\n其他 -> 标 failed 隔离"]

    OnApplied --> NextPush["继续 Push 下一批/重试项"]
    DeleteWin1 --> NextPush
    DeleteWin2 --> NextPush
    ThreeWay --> NextPush
    OnRejected --> NextPush
    SplitOne --> NextPush
    MarkFailed --> NextPush
    NextPush --> PushLoop

    PullLoop --> SendPull["GET /api/v1/sync/pull?cursor=...&limit=100"]
    SendPull -->|401 失效| Revoked
    SendPull -->|200| ApplyPage["逐条落库(跳过本地仍有未推变更的 entityId)\n保留本地照片/摆盘 -> 落库成功后写 nextCursor"]
    ApplyPage -->|hasMore == true| PullLoop
    ApplyPage -->|hasMore == false| Finish["刷新 RecipeLibrary + 更新 hasUnsyncedChanges\n若 needsAnotherPass 则再跑一轮"]
```

#### 6.1 核心对外属性与方法

- **只读状态（供 UI 绑定）**：
  - `var hasUnsyncedChanges: Bool`：队列中只要存在任意 `.queued` 或 `.failed` 记录即为 `true`（驱动首页设置按钮小红点与设置页「未同步」状态）。
  - `var isSyncing: Bool`：是否正在执行同步（驱动设置页「开始同步」按钮加载态与防连点）。
  - `var pendingCount: Int` / `var failedCount: Int` / `var currentCursor: Int64`（供 `#if DEBUG` 诊断区显示）。
- **业务写入钩子（本地编辑/换盘面/删除入口调用）**：
  - `func recordRecipeUpsert(previous: Recipe?, updated: Recipe) throws`：先执行 `ServerRecipeMapper.toSnapshot(updated)`（内含 `validated()`），写入队列并立即刷新 `hasUnsyncedChanges = true`，随后启动 **400ms 防抖**异步触发静默同步。
  - `func recordRecipeDelete(_ recipe: Recipe) throws`：写入删除变更并立即刷新 `hasUnsyncedChanges`，启动 400ms 防抖静默同步（若本地从未上云且无待推记录，`baseRevision == 0` 直接不入队或与原 `upsert(0)` 抵消）。
- **生命周期与手动触发入口**：
  - `func syncOnLaunch()` / `func handleSceneBecameActive()` / `func handleNetworkRestored()`：静默同步（网络不可达时静默返回，不弹 Toast）。
  - `func syncManually() async -> ManualSyncOutcome`：用户点击设置页「开始同步」调用。先将队列中 `.failed` 条目复位为 `.queued` 纳入重试；若离线、网络报错或同步结束后仍有残留未同步项，返回 `.failed(message: String)` 由设置页弹轻提示 Toast；全部清空且 Pull 完成返回 `.succeeded`。
  - `func closeAccount()`：立即取消当前 `syncTask` 与 `debounceTask`；**不删除磁盘 `pending-sync.json` 与 `sync-cursor.json`**。

#### 6.2 飞行中记录的后续排队刷新规则

假设食谱 X 的第 1 次编辑 `M1 (baseRevision = 1, latest = S1)` 正在网络传输中，此时用户又编辑了食谱 X，产生排队项 `M2 (baseRevision = 1, baseSnapshot = S1, latest = S2)`：
- 当 `M1` 返回 `applied(revision: 2)`：
  1. 移除 `M1`；
  2. 检查队列中是否存在 `entityId == X` 的后续项 `M2`：
     - 有 → 将 `M2.baseRevision` 刷新为 `2`（若 `M2.baseSnapshot == nil` 则补为 `S1`），**不覆写本机 SwiftData**（因为本机已是更新的 `S2`），标记 `needsAnotherPass = true` 立即推送 `M2`；
     - 无 → 将本机食谱 X 的 `serverRevision` 回写为 `2`。
- 若 `M1` 遭遇冲突并通过三路合并自愈成功拿到 `revision = 3`（最终内容为 `S1_merged`）：同理将 `M2.baseRevision` 刷新为 `3`、`M2.baseSnapshot` 保持 `S1`（下次推送 `M2` 时会自然保留 `M2` 的增量改动并与 `S1_merged` 衔接）。

#### 6.3 业务入口接入点

核对 iOS 食谱库全部修改与删除入口，确保无遗漏：
1. **食谱编辑保存**（`RecipeEditView` / `RecipeDetailViewModel` 保存入口）：先校验构造 `RecipeDraft`，保存前读取旧 `Recipe` 作为 `previous`，写完 `recipeRepository.save(updated)` 后调用 `syncCoordinator.recordRecipeUpsert(previous: previous, updated: updated)`。
2. **食谱换空盘样式**（若有显式切换空盘入口）：同理记录 `upsert`（携带新 `plateSeedID`）。
3. **食谱删除**（列表长按/滑动删除、详情页删除）：保持原有删除食谱 + 清理本机灶单引用逻辑，紧接着调用 `syncCoordinator.recordRecipeDelete(deletedRecipe)`。
4. **AI 入谱落库（`RecipeGenerationCoordinator`）**：保持直写 `recipeRepository`（后端 Worker 已落库，无需 Push），确保 `ServerRecipeMapper` 写入 `serverRevision = record.revision`，且**不入待同步队列**。
5. **明确不入同步队列的操作**：灶单增删勾选（`CookingList`）、烹饪倒计时（`CookingCountdownStore`）、本机拍照与摆盘坐标修改（Sprint 4 迁图片时接入）。

---

### 7. UI 界面与文案规范

#### 7.1 首页导航栏小红点（`Features/RecipeLibrary/RecipeLibraryView.swift`）

- 食谱库列表顶部**不增加**任何同步横幅或文字提示。
- 导航栏右侧原有设置入口按钮叠加条件红色小圆点（直径 `7–8pt`，系统警示红，右上角偏移，带轻量 `accessibilityIdentifier("library-settings-unsynced-badge")`）：
  - `syncCoordinator.hasUnsyncedChanges == true` → 显示红点；
  - `syncCoordinator.hasUnsyncedChanges == false` → 隐藏。

#### 7.2 设置页「数据同步」行与轻提示（`Features/Settings/SettingsView.swift`）

置于顶部账号区下方（Debug 与 Release 正式版均展示）：

| 状态 | 状态标签 | 副标题说明文案 | 操作按钮 |
| --- | --- | --- | --- |
| 已同步（`!hasUnsyncedChanges`） | `已同步` | `食谱和食记等数据与云端一致` | 无（保持页面干净） |
| 未同步（`hasUnsyncedChanges`） | `未同步` | `食谱或者食记可能有未同步的数据` | `开始同步`（点击后同步中显示轻量进度态并禁用重复点击） |

- **失败轻提示 Toast**：点击「开始同步」返回 `.failed` 时（如无网、网络超时、服务异常或存在异常单条），在设置页顶部/底部展示短暂浮层轻提示（约 2.5s 自动消失，文案如「同步失败，请稍后重试」或离线时「当前未连接网络，请联网后再试」），行状态继续保持「未同步」。

#### 7.3 `#if DEBUG` 开发同步诊断区收口（`Features/Settings/SettingsView.swift`）

- 移除 Sprint 1 占位的「+ 添加一条待同步测试记录」按钮。
- 保留 `#if DEBUG` 区域（Release 完全剔除），展示：
  - 当前账号 `userId`
  - 当前 `syncCursor`
  - 待同步队列数（`queued` 条 / `failed` 条）
  - 「校验当前会话（`/api/v1/me`）」按钮
  - 「重置游标并重新全量拉取」按钮（调用 `syncCoordinator.resetCursorAndPull()`，方便 Story 3.6 双设备联调）。

---

### 8. 涉及文件改动清单（iOS 仓库）

| 层级 | 文件 | 变更类型 | 核心职责 |
| --- | --- | --- | --- |
| 网络层 | `Core/Network/SyncAPI.swift` | 新增 | `SyncAPIProviding` 协议、`POST /api/v1/sync/push` 与 `GET /api/v1/sync/pull` 请求响应 DTO 及 `BackendAPIClient` 扩展 |
| 领域/持久层 | `Core/Domain/Recipe.swift`、`Core/Data/RecipePersistenceModels.swift`、`Core/Data/RecipeRepository.swift` | 修改 | `Recipe` 与 `RecipePersistencePayload` 新增可选 `serverRevision: Int?`（免迁移），支持按 ID 静默更新与删除 |
| 数据层 | `Core/Data/ServerRecipeMapper.swift` | 修改 | 入谱与 Pull 均写入 `serverRevision`；新增 `Recipe -> RecipeSyncSnapshot` 反向映射与前置校验；Pull 合并保留本机照片、摆盘与已有 `plateSeedID` |
| 数据层 | `Core/Data/AccountDataIsolation.swift`、`Core/Data/AccountPendingSyncStore.swift`、`Core/Data/SyncCursorStore.swift` | 修改/新增 | `AccountStorageLayout` 新增 `syncCursor`；升级 `pending-sync.json` 为带 `baseSnapshot` 的真实变更队列与队尾合并逻辑；新增单账号游标持久化 |
| 数据层 | `Core/Data/RecipeThreeWayMerger.swift` | 新增 | 字段级三路合并纯函数与跨块引用完整性兜底校验 |
| 业务层 | `Core/Sync/SyncCoordinator.swift` | 新增 | Push → Pull 单飞循环、400ms 防抖、冲突零弹窗自愈、400 单条隔离、飞行中排队刷新、401 保留队列收口 |
| 装配层 | `App/AppDependencies.swift`、`App/AppDependencies+Debug.swift`、`App/RootView.swift` | 修改 | 装配 `SyncCoordinator`、`SyncCursorStore` 与升级版队列；`RootView` 接入启动/前台/联网恢复触发；`ActiveAccountScope.close()` 取消任务不删盘 |
| 业务接入 | 食谱编辑保存与删除入口（`Features/RecipeDetail/`、`Features/RecipeLibrary/`） | 修改 | 编辑保存与删除食谱后记录队列并触发静默同步；Pull 收到软删除墓碑时复用本机删食谱与灶单联动逻辑 |
| 展示层 | `Features/RecipeLibrary/RecipeLibraryView.swift`、`Features/Settings/SettingsView.swift`、`Resources/Localizable.xcstrings` | 修改 | 首页设置按钮条件小红点；设置页「数据同步」行与失败轻提示 Toast；收口 `#if DEBUG` 开发同步诊断区 |
| 测试层 | `YouPuTests/RecipeSyncTests.swift`（新增）及更新 `AccountDataIsolationTests.swift` | 新增/修改 | 全覆盖队列合并、三路合并、删除优先、400 单条隔离、分页游标与照片保护、401 保留队列、账号隔离 |

---

### 9. 单元测试与真机联调计划

#### 9.1 自动化单元测试（`YouPuTests/RecipeSyncTests.swift`）

使用 `InMemoryRecipeRepository`、`InMemoryAccountPendingSyncStore`、`InMemorySyncCursorStore` 与 `FakeSyncAPI` 覆盖：
1. **队列合并与飞行中保护**：
   - 连续 5 次编辑同食谱合并为 1 条 `upsert`（保留最初 `baseRevision` 与 `baseSnapshot`）；
   - `upsert(0)` + `delete` 直接抵消清空队列；
   - `upsert(1)` + `delete` 合并为 1 条 `delete(baseRevision: 1)`；
   - 飞行中编辑同食谱不修改在途记录，前包 `applied(revision: 2)` 后自动刷新后包 `baseRevision = 2` 并补推。
2. **字段级三路合并与引用完整性兜底**：
   - A 改小贴士、B 改菜名 → 自动合并保留两处修改并重推成功；
   - A 与 B 同时改菜名 → 同一字段撞车以本次 `Local` 覆盖并重推成功；
   - A 改食材引用旧步骤名、B 删/改该步骤名导致合并后 `validated()` 失败 → 自动回退 `Local` 完整快照并重推成功。
3. **删除绝对优先**：
   - A 离线 `upsert` 撞上服务端 `conflict(deletedAt != null)` → 清理队列、删除本地食谱及本机灶单引用，不复活；
   - A 离线 `delete` 撞上服务端 `conflict(deletedAt == null, revision: 3)` → 自动更新 `baseRevision = 3` 重推 `delete` 成功。
4. **单条异常隔离与 `rejected` 处理**：
   - 批量 3 条触发 `400 VALIDATION_ERROR` → 自动拆单条试探，仅坏记录标 `.failed`，其余 2 条同步成功；
   - `delete` 遇 `rejected(not_found)` 静默移除队列。
5. **Pull 分页、游标推进与本地图片/盘面保护**：
   - `hasMore == true` 连续分页拉取，落库失败时不推进 `syncCursor`；
   - Pull 更新本地已有食谱时完整保留本机照片/摆盘元数据，服务端 `plateSeedId == nil` 时保留本机 `plateSeedID`；
   - 本地存在待推改动时，Pull 不覆盖该食谱。
6. **401 失效与账号隔离收口**：
   - Push/Pull 收到 `.sessionRevoked` 时立即触发 `onSessionInvalidated()`，且 `pending-sync.json` 与 `sync-cursor.json` 完整保留；
   - 切到账号 B 后队列、游标与食谱完全隔离，`hasUnsyncedChanges` 独立反映当前账号。

#### 9.2 真机与开发库联调准备

1. **开发阶段老数据清理**：
   - **iOS 真机**：升级本版前先手动卸载旧 App 再安装，登录后由 `cursor = 0` 自动全量拉取服务端食谱（全部自带完整 `serverRevision`）。
   - **后端开发库（可选）**：若需顺手清空本地 PostgreSQL 指定开发账号的旧测试食谱与任务，可在 Docker 数据库按 `user_id` 清理 `sync_mutations`、`recipes`、`ai_jobs` 并将 `users.last_sync_seq` 归零。
2. **Release 构建核对**：确认 `Release` 配置编译通过，设置页保留正式版「数据同步」行，不含 `#if DEBUG` 诊断区。

## 验收结论

验收完毕（2026-12-09：Story 3.5 已通过全部自动化测试、Release 构建核对与双设备真机联调验收）。

- 自动化测试通过：`RecipeSyncTests`、`AuthSessionTests`、`ServerRecipeJobTests`、`AccountDataIsolationTests` 共 62 项测试 0 失败（覆盖队尾合并、在途超时折叠、食材与嵌套用量级三路合并、删除绝对优先、400 单条隔离、Pull 本地照片与空盘保护、401 保留队列及账号隔离）。
- Debug 模拟器与 Release iOS 构建均通过，Release 产物保留正式版「数据同步」行且不含 `#if DEBUG` 诊断区。
- 真机与模拟器双设备联调通过：AI 入谱/编辑/删除跨设备同步且灶单不跨设备同步；飞行模式离线连续编辑合并为 1 条、首页无横幅仅设置按钮亮红点、设置页显示「未同步」且离线点「开始同步」弹轻提示 Toast、联网自动静默同步消隐；双端改不同食材（如真机改鸡蛋、模拟器改番茄）零弹窗自动三路合并保留双方修改；一端删一端改删除绝对优先不复活；被挤下线触发 `401 SESSION_REVOKED` 拒绝写入服务端且保留本地队列、切换账号零串号；重置游标全量拉取完整保留本机照片与空盘样式。
