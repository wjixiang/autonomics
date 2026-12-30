# OpenViking 与 Autonomics 知识管理对照

2026-12-30。Autonomics 以当前工作树为准，HEAD 为 `766e43922`。OpenViking 参考[发布页所列 v0.6.0](https://github.com/volcengine/OpenViking/releases/tag/v0.6.0) 与当日在线文档，在线文档可能领先发布包。以下为架构和调用路径对照，未部署 OpenViking 或运行性能测试。

## 选择建议

保留 Wiki、文献库与受管技能各自的编辑和版本机制。首先借鉴 OpenViking 的统一寻址、按预算选择上下文和增量处理记录。优先验证能否从一次任务同时生成可追溯的 Wiki 修订和 Skill 草稿。只有在需要跨应用共享上下文服务时，再评估引入 OpenViking 作为独立服务。

## 逐项对照

| 维度 | OpenViking | Autonomics | 设计判断 |
|---|---|---|---|
| 知识如何组织 | [虚拟文件系统](https://github.com/volcengine/OpenViking)用 viking:// 路径组织资源、用户记忆、会话与技能 | [Wiki 服务](../../crates/wiki/src/service.rs)组织词条、可复用 Cell、画布边、双链、引用和版本。技能由 [ACP 管理](../design/skill-lifecycle_zh.md) | 给已有对象加稳定引用和统一解析入口，目录可以作为视图 |
| Wiki 如何产生 | [上下文编译](https://docs.openviking.ai/en/features/context-compilation)以资源、笔记、网页、会话归档为输入，用指定 Skill 生成带来源的 Wiki、图谱或报告，可按配置增量运行 | [蒸馏指令](../../crates/acp/src/distillation.rs)要求按实体拆分、搜索已有词条、就地增补和建链。用户也可以直接编辑 | 科研词条需要保留人的修订。批量编译宜先产生差异预览 |
| 检索和读取 | [分层读取](https://github.com/volcengine/OpenViking)提供 L0 摘要、L1 概览、L2 原文。[检索接口](https://docs.openviking.ai/en/reference/api/retrieval)区分直接查找、会话规划和预算内的上下文装配 | [Wiki 搜索](../../crates/wiki/src/search.rs)支持中英文 BM25，[语义服务](../../crates/wiki/src/semantic/query.rs)提供词法与向量 RRF 融合。技能由[独立排序器](../../crates/acp/src/skills/ranking.rs)处理 | 先统一候选结果和预算。各路打分量纲不同，不能直接按原始分值混排 |
| 每轮推荐 | 上下文模式可跨轮去重，按预算返回可供模型使用的内容 | [ACP 管理器](../../crates/acp/src/manager.rs#L3682)分别追加技能与 Wiki 推荐。技能最多 3 项，[Wiki 推荐](../../crates/acp/src/wiki_recommendations.rs#L119)调用 [wiki_search](../../crates/wiki/src/tools/search.rs) 取最多 3 条，注入标题或 ID，按需读取 | 已有同轮推荐。优先给 Wiki 推荐增加可选混合检索和跨类型去重，保留授权路径 |
| 会话学习 | [服务配置](https://docs.openviking.ai/en/reference/config/server)将记忆提取、会话技能提取、自动提交分开配置。[记忆 API](https://docs.openviking.ai/en/reference/api/memory)提供记忆变化记录、案例、轨迹和经验结果查询 | [后台调度](../../crates/acp/src/manager/distillation.rs)按已处理序号、空闲时间等触发分叉。结果记录聚焦 Wiki 写入 | 复用现有增量边界，增加按目标分别记录的修改清单和失败重试 |
| 技能交付 | [技能库](https://docs.openviking.ai/en/features/skills)支持私有或账户共享技能、包导入和辅助文件索引 | [草稿](../../crates/acp/src/skills/install/studio.rs)、[试用](../../crates/acp/src/manager/skill_trial.rs)、按执行器分配、版本核验、项目锁和离线包 | 统一发现，保留既有分发。现有试用关闭 MCP，真实工具效果需要单独验证 |
| 版本和审计 | [快照](https://docs.openviking.ai/en/features/snapshots)按路径保存文件树版本，经验读取可关联后续轨迹结果 | 有词条版本、Cell 修订检查、[技能读取时版本](../../crates/acp/src/skills/history.rs)和[任务审计](../../crates/gateway/src/control_plane/review.rs) | 补齐跨对象的版本依赖。读取过不等于该知识使任务成功 |
| 访问范围 | [共享资源 ACL](https://docs.openviking.ai/en/features/access-control)支持账户内用户和组，个人记忆有独立边界 | Wiki 推荐经当前会话 Research MCP 授权，技能受[执行器、项目和调用策略](../../crates/acp/src/skills/routing.rs)过滤 | 先按各自权限筛选再合并。项目锁解决版本复现，不能当作保密边界 |

## 联合蒸馏的真实边界

OpenViking 的普通会话提交、工作流知识记忆、技能包和 Wiki 编译需要区分。官方配置中长期记忆提取默认开启，会话技能提取和自动提交默认关闭。记忆中的 skills 类别与可分发的 SKILL.md 有独立路径。使用 Skill 编译 Wiki 需要配置 Compile Runtime。不能根据统一目录推断一次提交就会同时更新 Wiki 并发布技能。

Autonomics 已能让同一个任务使用两种知识。写入方向上，当前分叉会话明确要求只写 Wiki，结果解析和观察记录也以 Wiki 条目为单位。只修改提示词无法可靠地创建、去重和验证技能草稿。

## 建议先做一个能独立验证的改动

以一次被退回后通过的文献检索任务为例。用户指出缩写和全称检索结果不一致，后续补查确认有遗漏。

1. 用任务尝试的 session_id 和 turn_id 关联审计、读取过的 Wiki 与技能版本。审核标准变化、无版本或未实际读取分别记录。
2. 仅分析一次，产生两份候选。Wiki 记录术语歧义、具体证据和适用范围。技能草稿增加条件化的补查步骤，并引用词条 ID 与版本。没有可复用步骤时只改 Wiki。
3. 复用原有写入接口，分别核对词条版本和技能修订。以来源轮次范围、目标对象和候选摘要防重。若 Wiki 成功但草稿失败，仅重试草稿。若原文已被人修改则重新比较。
4. 对后续新任务比较当前推荐、只加 Wiki、只加草稿、两者联合四组。固定模型、工具、检索库和 token 预算，观察首次审计通过率、nDCG@10、错误引用、延迟、成本。覆盖相关但不应展开缩写的反例。
5. 发布沿用受管技能预览和项目锁。词条发生相关变更后提醒验证，避免自动覆盖已发布技能。Wiki Cell 如需显示 Skill，仅保存引用与版本选择，技能正文继续由 Skill Manager 管理。

若评估第三方服务，先将获准的测试资料单向导入隔离实例，对照本地检索。重点测试撤权后是否仍能看到摘要、源对象删除后的索引失效、来源能否回到确切版本，以及额外运行成本。通过影子评测前保持单一写入来源。
