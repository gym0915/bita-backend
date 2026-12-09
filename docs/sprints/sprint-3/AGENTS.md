# sprint-3/
> L2 | Parent: ../AGENTS.md

- `01-服务端真实AI入谱与用量记录.md`：Worker 接入 DeepSeek 流式生成、Prompt v1.2.0、有限重试、单用户并发与 `prompt_invocations` 用量表。
- `02-食谱同步数据表设计.md`：账号串行 `sync_seq` 游标、扩展 `recipes` 与 `sync_mutations` 幂等表（灶单仅本机隔离不同步）。
- `03-食谱增量同步API.md`：`POST /api/v1/sync/push` 与 `GET /api/v1/sync/pull` 增量同步、乐观锁冲突与失效会话拒写。
- `04-iOS设置页去密钥与真实入谱联调.md`：正式版设置页去模型密钥要求，适配真实 AI 长耗时与错误重试体验。
- `05-iOS食谱离线编辑及多端同步.md`：iOS `serverRevision`、待同步队列、Push/Pull 同步协调器、静默三路合并冲突与设置页同步状态。
- `06-端到端联调与Sprint3验收.md`：双设备全场景验收、用量与日志安全核对及评审收尾。

[PROTOCOL]: Update this header on change, then check AGENTS.md
