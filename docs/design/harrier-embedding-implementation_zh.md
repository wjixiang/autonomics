# Harrier 0.6B 默认嵌入模型实施方案

2026-12-27 · 默认模型已选定，下文为分阶段设计，已落地范围见 PR2 至 PR5 记录。配套阅读 [公共检索设计](embedding-retrieval_zh.md) 和 [三模型实测记录](../benchmarks/harrier-embedding-baseline-linux.json)。

## 1. 产品决定

**新库首次开启语义检索时预选 Microsoft Harrier OSS v1 0.6B。** 桌面与 CLI 都通过同一个 Rust 服务按需安装，用户无需安装 Python 或 Ollama。基础安装包不附权重，未开启时不探测网络、不起推理进程、不扫描语料。安装模型、允许某个库编码、设置默认搜索模式是三个独立动作。

| 用户状态 | 行为 |
|---|---|
| 初次使用 | 关键词可直接用。点击「启用混合检索」，显示目标库、字段、模型及运行时下载量、预计索引空间。一次确认仅执行所列步骤，索引就绪后可记住该库的混合偏好 |
| 模型已安装 | 复用已验证的同版文件，仍需选择库和字段。所有库都可共用只读权重，向量与任务各自隔离 |
| 已有 Qwen3 或自定义 Ollama | 保持配置、签名、索引、查询偏好与远端许可。展示「试用 Harrier」和迁移成本，不在升级时重算 |
| 已显式禁用或没有联网条件 | 继续关键词检索。支持导入官方离线包；不自动改用外部端点 |
| 显式指定其他配置 | 优先使用库绑定。未绑定时先取用户指定的新库默认值，再取内置 Harrier。绑定缺失或损坏进入修复流程，不切换模型 |
| 暂不支持的平台 | 明确显示当前系统或指令集缺少运行时，可手选原 Ollama 路径。禁止静默安装替代模型 |

首发覆盖本地 Wiki、已入库文献。外部文献发现、ACP 技能路由、聊天内容不继承授权。270M、GPU 加速、远端 OpenAI 兼容服务、ANN 和重排另行评测，不阻塞首版。

### 为什么选它

实测使用 i7-13700KF 的 8 个性能核，PyTorch 2.8.0 CPU FP32，Transformers 4.57.6，3 轮轮换顺序，每模型预热后 180 次英中查询与 96 篇批量文献，每批 4 篇、最多 256 token。RSS 含独立进程和加载开销。主测期间 GPU 离线评测使用其余 CPU 核，机器仍有共享负载。下表检索分数为 nDCG@10 × 100。

| 模型 | 英文 | 中文 | 英查中 | CPU P50 / P95 | 篇/秒 | 查询后 / 峰值 GiB |
|---|---:|---:|---:|---:|---:|---:|
| Harrier 0.6B | 76.45 | 39.73 | 39.00 | 120 / 164 ms | 2.36 | 2.60 / 3.70 |
| Qwen3 0.6B | 70.11 | 38.23 | 35.58 | 114 / 172 ms | 2.72 | 2.60 / 3.70 |
| Harrier 270M | 75.12 | 36.72 | 31.90 | 38 / 416 ms | 9.86 | 1.41 / 1.90 |

英文为 SciFact 300 问、5,183 篇标题摘要，最长 512 token。中文与英查中各 110 问，统一检索 NeuCLIR Tech 所有被评审过的 27,397 个中文标题。GPU 生成稠密向量后精确余弦排序，270M 用 FP32，其余 FP16。每个模型抽检 16 条与 CPU FP32 的余弦均超过 0.99999。按问题配对重采样 10,000 次，Harrier 0.6B 相对 Qwen3 中文单语差值的 95% 区间跨零。英查中 Recall@50 为 49.34% 与 49.51%，优势主要在前排排序。**中查英、真实 Wiki、量化版和应用混合检索仍需验收。**

## 2. 冻结模型与编码契约

| 项目 | 首版约定 |
|---|---|
| 模型 ID | `microsoft/harrier-oss-v1-0.6b`，内部预设 `managed.harrier-oss-v1-0.6b`，默认值由服务端目录唯一提供 |
| 原始版本 | [官方固定修订](https://huggingface.co/microsoft/harrier-oss-v1-0.6b/tree/f9b9dc8d367d443f2479d27aa5d8d2850c0774ee)，权重 SHA-256 为 `6bb124227f33c3dbf7fbbd38119b2afa8be959e93666d3c9be7142b66708b66c` |
| 分词 | 使用同修订 tokenizer.json，SHA-256 为 `def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a`。保留原始 Unicode 和换行。正文中形似特殊 token 的字符串纳入回归 |
| 输出 | [模型卡](https://huggingface.co/microsoft/harrier-oss-v1-0.6b)指定最后一个有效 token，1024 维，FP32 做 L2 归一化，余弦排序。首版保留 f32 索引，不截维 |
| 发行候选 | 从固定权重在发行 CI 转换 GGUF F16，再量化 Q8_0。固定 [llama.cpp](https://github.com/ggml-org/llama.cpp) 提交、构建器、参数与各产物摘要。F16 作对照，Q8 未过门槛则暂缓该包发布 |
| 上限 | 模型标称 32,768 token。首版产品默认每个推理序列最多 512 token，含指令与特殊 token。此上限与历史测试截断策略有别，产品不静默丢弃后文 |

**容易产生错误的细节。** 实测修订的 tokenizer 后处理会追加 `<|endoftext|>`（151643），config.json 中 eos_token_id 为 151645。以分词器输出为准。字符串 `test` 应得到 `[1944,151643]`，`单细胞 RNA-seq` 应得到 `[23990,102150,40114,7806,80,151643]`。运行时接收已处理好的 ID，禁用二次加 BOS/EOS、聊天模板和隐式指令。对照单条、带 padding 批次和不同顺序下的最后有效位置。

查询统一渲染为 `Instruct: {instruction}\nQuery: {text}`，文档直接编码。文献沿用 [SemanticProfile::query_input](../../crates/bib-base/src/semantic_index.rs) 的英文指令 `Given a scientific claim, retrieve scientific papers that provide relevant evidence.`。Wiki 首版候选为 `Given a question, retrieve relevant knowledge base passages that answer it.`。在领域入口渲染一次，驱动只分词。空查询、纯筛选和精确导航走原入口。超长查询返回允许长度和实际长度，文档按结构重新切分。禁止用题名填满整个窗口，前缀先限长并记录策略。

### PR2 实施记录

[本地目录和配置注册表](../../crates/embedding-runtime/src/lib.rs) 固定 [PR1 实测](../benchmarks/harrier-gguf-pr1_zh.md) 的 Q8_0 候选。预设可选，未随程序安装。在 PR2 阶段尚未接入模型驱动，解析预设返回 `ModelMissing`。不自动下载，不探测 Ollama，不改变库的默认搜索模式。

以下路径均位于已认证的 `/api/v1` 下。

| 方法与路径 | 行为 |
|---|---|
| GET `/embedding/catalog` | 读取内置预设、模型与分词器摘要、大小、许可、输出契约、安装状态和内置默认引用 |
| GET `/embedding/profiles` | 列出内置和已注册的全部版本，以及新库预选引用 |
| POST `/embedding/profiles` | 提交 `id`、`preset_id`、`cpu_threads`（1–8）、`batch_size`（1–4）、`idle_timeout_secs`（1–86400）。同一配置重复提交返回同一版本。保留 `managed.` 前缀，不接收文件路径、端点或凭据 |
| PUT `/embedding/profiles/default` | 提交精确的 `id` 和 `version`。可用目录返回的 `builtin_default` 恢复预选。版本不存在时拒绝修改 |

系统库以 `embedding_profiles` 保存自定义版本，`embedding_preferences` 保存预选。调整运行参数生成新版本，向量空间保持不变。Wiki 和文献库各增加空的 `semantic_binding_v2`，原 `/embedding-config` 和文献库 v1 继续独立工作。

[ResearchServices](../../crates/runtime/src/research_services.rs) 向两个库注入同一个管理器。可信宿主按库和用途传入授权，解析器逐次返回查询或建库句柄。单独打开库时缺少解析器会返回 `Unavailable`。PR3 接入安装和真实推理，后续库级接口负责生成、核对与撤销授权，当前不从库文件自动创建授权。

### PR3 实施记录

[构建、安装、运维与离线测试](../../crates/embedding-runtime/README.md) 覆盖原生 CPU 推理、安装任务与进程管理。系统设置和 `autonomics embedding` 共用 Gateway。新增运行状态 `GET /api/v1/embedding/runtime` 和手动卸载进程 `POST /api/v1/embedding/runtime/unload`。安装、固定输入自检和删除均需要精确的配置引用。当前只使用内置可信目录，未发布独立签名目录和公共权重地址。库级启用和检索分别由 PR4、PR5 接入。

### PR4 实施记录

在系统设置安装 Harrier 后，进入文献库的主题检索，打开本地 Harrier 设置。默认只处理题名和摘要，可分别勾选标注和附件正文。预览会显示来源数、粗估块数、向量大小、磁盘可用空间和旧端点。确认后才建库。默认停止旧 Ollama 请求，用户可以选择在迁移期间继续使用原端点。未绑定的旧库沿用已有设置。托管模式需要持久化文献库、Tantivy 和宿主注入的解析器。

| 相对路径（以 `/api/v1/bib/search/semantic/v2` 为根） | 调用方式 |
| --- | --- |
| 根路径 GET | 读取 revision、授权状态、活动和候选代、回滚信息、进度与故障 |
| `/plan` POST | 提交固定版本的 profile 和三个可选布尔字段 `include_annotations`、`include_fulltext`、`keep_legacy`。预览只在当前服务中保留五分钟，新预览替换前一个 |
| 根路径 PUT | 请求体使用预览的 `plan_id`，If-Match 使用预览的 revision。计划失效或来源变化后需要重新预览 |
| `/maintenance` POST | If-Match 使用当前 revision。支持 pause、resume、retry、rebuild、cancel_build、rollback、disable 和 purge。回到 Ollama 必须同时传入 `confirm_legacy_origin`。清除前先停用 |

宿主按文献库规范路径保存绑定指纹。复制到新路径或旧配置发生变化时，需要重新确认。每个候选代在独立目录中复用增量索引，发布前重新打开快照并复查来源修订和提交令牌。查询仍通过 `/api/v1/bib/search/v2` 的 hybrid 模式执行，返回原文定位证据。索引未就绪时可手动切回关键词。清除托管索引保留文献、模型文件和旧版 v1 文件。

磁盘预估按每 384 个字符近似一块、每块 4096 字节估算。提交时检查向量所需空间，文件映射、临时写入和分词差异仍可能导致实际空间不足。实际切块使用模型分词器，包含题名、换行和结束标记在内最多 512 个 token。

回归测试使用 `cargo test --locked -p bib-base --test managed_semantic`。本地有 PR3 离线包与原生 worker 时，运行 `HARRIER_TEST_DIR="$PWD/target/pr3" cargo test --locked -p runtime --test harrier_bibliography -- --ignored`。

### PR5 实施记录

在系统设置安装 Harrier 后，从 Wiki 侧栏的搜索视图打开「本地索引」。预览会显示当前库的词条数、估计分块数及向量占用。标题和别名固定纳入索引，Markdown 正文、批注可以分别选择。确认后后台建库，搜索仍默认使用关键词。勾选「混合检索」后才会编码问题。结果显示两路排名和原文片段。点击命中时，界面重新读取词条和 cell 并比对内容摘要，原文已变化则要求重搜。标题和旧库无实体 cell 的正文打开词条，其余命中打开对应 cell。

旧的 GET 和 POST `/api/v1/wiki/search` 保持不变。新接口通过网关凭据或浏览器会话认证。库绑定指纹还需要与当前宿主和库路径匹配。迁移到新路径后需重新预览并确认。系统沿用网关现有的单用户权限边界。

| 路径（相对 `/api/v1/wiki/search`） | 行为 |
| --- | --- |
| POST `/v2` | `mode` 默认 lexical。hybrid 默认严格执行，只有显式传入 `fallback: "lexical"` 才允许索引未就绪等情况回退。授权失败、请求无效或修订冲突不会自动重试。返回实际模式、原因、两路名次和原始 UTF-8 字节范围 |
| GET `/semantic/v2` | 查询授权、修订、活动代、目标代、回滚代、待处理数、已建块数和错误 |
| POST `/semantic/v2/plan` | 固定 profile 版本和 include_md、include_notes。预览五分钟有效，每个库句柄只保留最新一份 |
| PUT `/semantic/v2` | 传入 plan_id 和 If-Match 修订。来源或绑定发生变化后必须重新预览 |
| POST `/semantic/v2/maintenance` | 传入 action 和 If-Match 修订，支持 pause、resume、retry、rebuild、cancel_build、rollback、disable 和 purge。清除前先停用，清除只影响当前库的语义索引 |

CLI 通过运行中的网关访问当前 Wiki，输出 JSON。可用 `--no-md`、`--no-notes` 缩小预览范围。下面的修订号和计划 ID 需替换为实际返回值。

```sh
autonomics embedding index --library wiki plan
autonomics embedding index enable --plan-id PLAN_ID --revision 0
autonomics embedding index status
autonomics embedding index search '如何测量单个免疫细胞的基因表达？' --tag 方法 --fallback
autonomics embedding index maintain pause --revision 2
```

[存储层](../../crates/wiki/src/storage/turso_wiki_storage.rs)与词条更新同事务写入变更序号及分代队列。[后台任务](../../crates/wiki/src/semantic/worker.rs)使用独立连接和可过期的任务租约，事务外分词和推理。块位置与向量分开保存，库内相同模型空间和输入哈希可复用向量。新代追平后，在业务库事务中检查待处理数和标题覆盖再发布。编辑期间严格混合检索可能短暂不可用，侧栏会标明何时仅返回关键词结果。

首版对过滤后的向量做精确扫描，按词条取最高分块，与 BM25 各取前 100 名，等权 RRF 的 k 为 60。容量预估按字符数近似，未计入数据库开销及旧代。没有使用大规模语料校准耗时或检索增益。离线原生测试可用 `HARRIER_TEST_DIR="$PWD/target/pr3" cargo test --locked -p runtime --test harrier_wiki -- --ignored`，侧栏测试在 `apps/gui` 下运行 `node tests/wiki-semantic.mjs`。

## 3. 运行时和包管理

### 组件与调用顺序

1. [Gateway daemon](../../crates/gateway/src/daemon.rs) 经 [ResearchServices::open](../../crates/runtime/src/research_services.rs) 创建进程级 EmbeddingManager。只读本地目录，失败只标记语义不可用。依赖由 runtime 向 Wiki 和 Bib 注入，Electron 仅显示界面。
2. [text-embedding](../../crates/text-embedding/src/provider.rs) 保留 TextEmbedder、embed、batch_embed 与 signature，新增可注入的 EmbeddingResolver 和输入预算接口。解析结果包含同一空间的查询、建库两个调用句柄，按用途调度。用批次位置或唯一 ID 校验一一对应，重复 ID 不得被 BTreeMap 静默覆盖。
3. 新建 `crates/embedding-runtime` 实现目录、安装、分词、调度和子进程管理。该 crate 依赖 text-embedding，不依赖业务库。原 Ollama 路径仍可独立构造；默认模型 ID 与旧 Ollama tag 分属不同类型。
4. 单独发布 `autonomics-embed-worker`，以小型原生适配程序链接固定 llama.cpp。通过父子进程专用 stdin/stdout 传长度前缀帧，不开放端口。独立构建让普通 Cargo 编译和 CI 无需 C++ 推理依赖。首个技术验证必须证明 Qwen3Model 无生成头的权重可正确转换、按序列池化和隔离批次；转换不兼容时先修转换或采用同协议替代实现，不把未经验证的第三方 GGUF 当作产品模型。
5. CLI 的模型管理和混合搜索优先连接当前 Gateway。独立 CLI 显式创建同一管理器时复用文件锁和本地授权；无管理器的 Rust 调用仍可执行词法和旧 Ollama。单个 Gateway 内每种权重最多加载一次，多个进程以独占设备租约避免重复常驻，冲突时报告占用者。

### 可验证的安装与卸载

- 首发对齐 [发行矩阵](../../.github/workflows/release.yml) 的 Linux x86_64、macOS arm64、Windows x86_64。首版 CPU 优先，检查指令集、系统版本与动态库。模型文件跨平台共用，运行时按 target 分发。macOS 签名与公证、Windows 签名、Linux 最低运行环境均用真实安装包测试。
- 目录清单锁定模型修订、权重与 tokenizer 摘要、量化方法、运行时构建 ID、平台、ABI、协议版本、文件大小、许可、来源与最低应用版本。发布方签名，宿主用内置公钥和成熟验证库校验。目录版本防回退，明确保留可用的已验证旧版本。附模型 MIT、运行时及依赖许可与归属。下载量按最终产物统计。
- 在应用私有数据目录的 `embeddings/{artifacts,runtimes,staging}` 分区，按摘要寻址。配置库只放清单、引用、任务与版本，业务库只引用不可变 ID。下载须由本机管理权限触发，限官方清单来源，禁止客户端传入可执行路径。离线导入同样验证签名、摘要、路径边界与解压大小。
- 先检查空间与写权限，取得产物锁。下载到同盘临时目录，断点续传核对 ETag，不匹配则重新开始。校验后在隔离目录运行固定样例，再原子发布目录和激活记录。启动时清理失效租约，接续合法任务。取消或断电不影响旧版本。模型更新只新增版本。
- 卸载先列出活动绑定、候选代和回滚引用。有引用时返回冲突并提供停用或解除绑定操作。删除权重不删除业务资料或向量，清除索引走独立操作。共享产物只有零引用且无在用租约时才清理。禁止删除用户 Ollama 模型。

### 进程协议和资源预算

首版使用有上限的二进制帧，握手报告协议版本、构建 ID、空间、维度和可用上下文。请求包括 request_id、截止时间、序列 ID、token ID 列表；响应按序列返回向量和计数。多序列各自从位置零开始，注意力与池化完全隔离。每批拒绝缺项、重复、非有限值、零范数或错误维度。子进程无下载、业务数据库和凭据职责，父进程退出即回收。

建议起点为一个推理槽、最多 8 个物理核、每批 4 个序列且合计不超过 1024 token，实际不超运行时物理批量和上下文。查询优先，每连续 8 次交互后允许一个后台小批次，多个库轮转。空闲 5 分钟卸载。查询、加载、索引各设独立超时，用户可取消。取消后先移除排队项，在途结果按请求与授权版本丢弃。单库取消不得杀死其他库请求。崩溃有限重启，连续失败暂停并提供诊断。仅记录计数、错误类、阶段耗时和内存。

## 4. 数据模型和兼容迁移

| 存储位置 | 拟新增记录 | 不变量 |
|---|---|---|
| 系统 config | embedding_profiles、embedding_artifacts、embedding_install_jobs | profile_id + version 不可变。引用已验证的产物。下载任务按产物去重。凭据只存受保护的引用 |
| 每个库 | semantic_binding_v2 | 库 UUID、授权代、开关、字段、活动代、目标代、默认模式和并发版本。导入、复制或新设备打开未知库时重新确认绑定，库文件不授予主机执行或外发权限 |
| 每个库 | semantic_generations、semantic_dirty | 每代记录空间、来源水位、切分策略、索引位置、状态、租约。待更新项按来源键合并，删除也产生事件 |
| 向量存储 | 每代块映射与库内向量缓存 | 位置和内容分开，向量键为库 UUID、space_id、精确输入哈希。禁止在不同模型、量化或库之间复用 |

将规范序列化与版本号纳入哈希。space_id 覆盖权重、分词器、特殊 token、量化、影响输出的运行时版本、池化、归一化及维度。文档策略 ID 覆盖字段、模板、切分、偏移规则。检索版本再加查询指令、融合参数和允许范围。查询策略变化仅影响新版查询缓存与游标。旧 Bib v1 继续使用原签名规则。

### 文献库接入

- [BibShared](../../crates/bib-base/src/shared.rs) 与 [BibBase](../../crates/bib-base/src/bib_base.rs) 增加带 resolver 的打开方法，保留原签名。[SemanticService](../../crates/bib-base/src/semantic_service.rs) 现有私有 Connector 接入解析器。内部将配置改为显式的 LegacyOllama 和 BoundProfile 两条路径，迁移 PreparedSemanticQuery、状态、覆盖范围和维护检查，避免虚构 origin 或 digest。Legacy 引擎报告需要 Tantivy，不自动更换搜索引擎。
- 原 bibliographySemanticConfig 的 JSON 有 deny_unknown_fields。保持原表和 `.semantic-v1` 兼容，v2 绑定单独存储。旧接口继续操作 v1；v2 激活后旧写请求返回 409 与新入口，旧读返回实际 v1 已停用并由新接口说明活动绑定。旧版应用只会看到词法模式。重新升级时若发现旧配置代改变，暂停 v2 并提示选择，防止两个任务同时生效。
- 默认题名和摘要。标注、附件全文分别授权，沿用来源定位、页码、附件摘要和提取版本。短文用题名换行加摘要，长文按句和 token 预算切块。保持[硬约束和加权 RRF](../../crates/bib-base/src/hybrid_search.rs)深度 100、k=10、向量权重 4 作为对照。新模型参数须经开发集评测后冻结，禁止用验收集反复选参。

### 从 Qwen3 切换到 Harrier

1. 规划期只读检查库修订、现有代、预计块数、空间和旧服务授权。新代每块向量至少 4096 字节，加上映射、临时写入和回滚代。两者都是 1024 维，仍须全量重编码。显示当前是否仍会向旧端点发送请求。
2. 用户确认后记录目标代和预期配置版本。v2 向量写入独立的 `.semantic-v2/<generation>`。仅当旧绑定获准且未过期时继续旧查询；撤销外发时立即停止旧服务，过渡期间用关键词。禁止为比对自动向两个端点复制用户问题。
3. 后台从权威源分页读取，事务外推理，分批持久化，从变更序号追平。新代准备完成后检查模型、授权、配置、来源修订、提交令牌、待处理项和块覆盖，确认文件已持久落盘并可重新打开。
4. 在业务库单个事务内比较预期代号，保存回滚指针、停用旧 v1 配置并切换活动代；进程随后装载新快照。若发布前崩溃，候选代可续建；若发布后崩溃，重启按活动指针恢复。旧进程写回、旧查询和游标均须检查代号。快照未就绪时按请求降级，绝不跨代混排。
5. 默认保留一个可回滚旧代，显示空间并允许清除。回滚前重新确认远端授权与源水位。源已变更时先补齐，不直接恢复过期证据。磁盘无法容纳双份时暂停，可由用户明确选择清旧后重建，说明期间仅有关键词且失去快速回滚。

### Wiki 接入

沿用 [Wiki 增量索引方案](embedding-retrieval_zh.md#4-wiki-索引的最小实现)。[Turso 写入](../../crates/wiki/src/storage/turso_wiki_storage.rs) 与 dirty 事件同一事务，现有 Wiki worker 不等待模型。标题别名独立成块，md 和 note 保留 entry_id、cell_id、内容摘要与原文字节范围。建议起始正文预算 384 token、重叠 48，总长含前缀不超过 512。共享 cell 变更须失效所有引用词条；重排仅更新位置。首版不索引历史、回收站、嵌入文件或外链。

已有 BM25 单独运行。两路先按权限、全部标签、时间和删除状态限定允许集，再按词条聚合最高分块，分别取前 100。Wiki 初试等权 RRF、k=60。保留各路名次、最佳证据和实际检索模式。返回前复查可见性与来源修订。引用跳转失败时提示内容已变更，不定位过期片段。

## 5. 对外接口与交互

以下路由均为新设计，公共前缀为 `/api/v1`。沿用 [Gateway 路由](../../crates/gateway/src/server/router.rs)、[Bib API](../../crates/api-server/src/bib.rs) 与 [Wiki API](../../crates/api-server/src/wiki.rs) 的边界，更新 OpenAPI、客户端、CLI 帮助与中英文资源。

| 接口 | 行为 |
|---|---|
| GET /embedding/catalog、GET /embedding/profiles | 本地列出默认预设、产物版本、支持平台、下载量、许可、状态及可见引用。GET 不触发联网 |
| POST /embedding/installations、GET /embedding/jobs/{id} | 按预设和版本安装，202 返回 job_id，幂等键去重。离线包通过受控上传 ID 引用。支持进度、取消及恢复 |
| POST /embedding/jobs/{id}/cancel、POST /embedding/profiles/{id}/probe | 取消安装或用固定输入执行自检，返回版本、维度、运行设备与耗时 |
| DELETE /embedding/installations/{id} | 使用预期版本卸载，仍被引用时返回 409 和调用者可见的阻塞原因 |
| GET /{bib或wiki}/search/semantic/v2、POST …/plan | 返回当前和目标绑定、覆盖、失败、索引水位与进度。预览给出 plan_id、失效时间、字段、空间、预计耗时范围及是否重建 |
| PUT …/semantic/v2、POST …/semantic/v2/maintenance | 带 plan_id 与 If-Match 提交。维护支持 pause、resume、retry、rebuild、cancel_build、rollback、disable、purge。过期计划需刷新 |
| POST /wiki/search/v2、已有 Bib 搜索 | Wiki 新接口支持 lexical 和 hybrid。Bib 保持原请求、严格错误与游标契约，新 GUI 明示后才可重试关键词。旧 Wiki GET/POST 不改 |

库绑定计划示意，服务端从预设解析真实的不可变版本并写入计划。构建提交以计划为准，不接受客户端覆写路径、模板或范围。

```json
{
  "preset_id": "managed.harrier-oss-v1-0.6b",
  "fields": ["title", "abstract"],
  "preferred_mode": "hybrid",
  "allow_remote": false
}
```

模型状态依次为未安装、下载中、验证中、已安装，运行时另报未加载、加载中、可用、故障。库状态独立显示停用、等待安装、构建中、追平中、可用、暂停、过期或失败。切换期间同时展示活动代和候选代。进度使用已完成块数和估计总数，估时基于本机实际吞吐。暂停保留有效查询；关闭撤销后续推理；清除需明确范围，不触碰源资料。

建议错误码有 model_missing、platform_unsupported、runtime_failed、index_stale、budget_exceeded、query_too_long、binding_changed。授权失败直接拒绝。仅对显式允许回退的请求保留全部硬条件重跑词法，返回 effective_mode 和 reason。无权限、非法查询、分页失效均不自动重试。模型管理限本机管理员，Agent 只有库授权范围内的搜索权限，不能下载、换端点、扩大索引或清库。

### 客户端改动

- [系统设置](../../apps/gui/src/features/system/config.tsx) 新增模型管理页，托管 Harrier 为新库预选，现有 Ollama 表单明确标为外部服务。保留旧 `/embedding-config` 和 Ollama 默认 tag 的兼容语义。模型清单、状态与安装组件放在 `features/embedding/`，其他功能通过 index.ts 导入。
- [文献设置](../../apps/gui/src/features/bibliography/semantic-search.tsx) 将模型来源与字段拆开，托管模式隐藏 origin、digest、num_ctx 和维度。迁移时展示重建成本和撤销远端使用选项。Wiki 复用安装组件，独立选择范围。搜索框显示当前模式、索引状态和降级原因，结果可跳转。
- 拟新增 `autonomics embedding list|install|status|verify|remove` 和 `autonomics embedding index plan|enable|status|pause|resume|rebuild|rollback|disable|purge --library bib|wiki`，支持 JSON 输出、等待任务和取消。CLI 与 GUI 调同一服务。CLI 直接打开数据库时无绑定权限不得自动创建模型。

## 6. 分批实施与发布判定

每批独立合并。正式目录只有在对应发行目标验收后才标记可安装。以下目标是建议门槛，不能当作已测数据。

| 批次 | 实现范围 | 验收与退路 |
|---|---|---|
| PR1 · 可行性 | 固定上游修订、许可与转换工具，制作私有测试用 F16/Q8 样包及 worker 原型，保存公开短文本的原始模型参考向量 | 验证 ID、最后 token、批量隔离、归一化和质量。失败止于原型，不发布目录项 |
| PR2 · 配置与注入 | 引入预设、解析器、运行时依赖注入、v2 表、旧库升级夹具、假驱动及无网络测试 | 全新启动零推理，已有 v1 原签名、游标和排名保持一致。关闭新入口即可退回 |
| PR3 · 安装与运行 | 平台构建、签名目录、安装任务、离线包、进程协议、限流、诊断、CLI 与系统设置 | 三平台分别离线冒烟，覆盖下载中断、损坏包、磁盘满、并发安装、崩溃与退出回收 |
| PR4 · 文献 | 新库托管绑定、旧库双代迁移、字段控制、状态和证据。先复用现有精排与融合 | 旧库无自动外发和重嵌入。切换中杀进程、并发编辑、旧游标、撤权与回滚通过 |
| PR5 · Wiki | 事务变更队列、后台建库、混合查询、授权与 GUI 跳转。仅提取两库实际共享的检索代码 | 编辑、共享 cell、回收恢复、永久删除、切库、重启、重建期间词法可用 |
| PR6 · 发布 | 固定评测、安装包端到端、用户文档、Agent 说明，按平台开放目录 | 每个平台可独立停止新安装，保留已有可用版本和关键词功能。禁止清库式回退 |

**关键路径为 PR1 → PR2 → PR3 → PR4/PR5 → PR6。** 首个演示从无 Ollama 的干净环境开始，安装一次后断网；为文献题名摘要与一个 Wiki 分别建库，执行问题检索并定位证据。再编辑共享笔记，确认新内容可检索、旧内容不返回，最后验证停用和恢复。

### 必须记录的验收结果

1. **模型一致性。** 固定不少于 256 条公开或合成的中文、英文、符号、换行、超长边界输入，分词 ID 和模板逐项一致。参考 CPU FP32。候选 Q8 与参考向量余弦中位数建议 ≥0.995、最小值 ≥0.98。同一文本单条与变序批次结果余弦 ≥0.9999，无无效向量。达不到先排查分词、序列隔离和池化。
2. **检索质量。** 原样重跑三组稠密基准，分别检查 nDCG@10 与 Recall@50 绝对下降不超过 0.01。此处允许复现原截断，仅用于模型对照。另测产品分块和真实混合检索，对照词法、Qwen3 混合、Harrier 纯向量和 Harrier 混合。新增中查英、Wiki 同义改写、数字和标识符，按主题冻结独立测试集。报告配对区间和退化案例。硬条件、权限、证据错误零容忍。旧库自动重算数为零。
3. **性能。** 同一硬件、线程、长度、批量和冷暖条件，单独测最终 worker 的 P50/P95、首查、批量吞吐、峰值与空闲释放。参考机建议热查询 P95 ≤200 ms、查询后 RSS ≤1.5 GiB、4 篇 × 256 token 负载 ≥3 篇/秒。另测 1 万 Wiki、10 万文献端到端与四客户端，关键词 P95 回归 ≤5%。报告模型和索引分项、存储压力与平台差异；未达标按瓶颈调优。
4. **故障与隐私。** 本地假服务计数验证未启用、已撤权、安装失败、切换工作区均无未授权请求。模拟下载篡改、队列拥塞、进程异常、超时取消、过期租约、库复制和备份恢复。监测只保留汇总，不采集问题、标题、向量、路径、凭据与片段。
5. **仓库检查。** 单元与集成测试放在对应 crate，GUI 增加模型安装、Wiki 混合与 Bib 迁移 Playwright。前端变更后在 apps/gui 运行 npm run build:gateway，再从仓库根运行受影响 crate 的 cargo test --locked、cargo fmt --all --check 与 cargo clippy --workspace --locked -- -D warnings。常规 CI 用确定性假驱动；带固定模型的发行任务单独验证真实包，保留机器信息、清单摘要、原始指标及失败原因。

## 7. 发布前的决策边界

[PR1 量化报告](../benchmarks/harrier-gguf-pr1_zh.md)固定了模型、转换器和权重摘要。[PR6 发布报告](../benchmarks/harrier-pr6_zh.md)记录了两库验证、检索质量和性能门槛。Linux 开发归档通过功能验证。[后续实测](../benchmarks/harrier-capacity_zh.md)覆盖了 1 万 Wiki 和 10 万文献的索引与混合检索，CPU 长尾已经降低，仍有负载相关的性能波动。正式发行矩阵各平台默认暂停新安装，保留已安装模型、关键词与用户既有 Ollama 功能。按[发布步骤](../../scripts/harrier/README.md)独立验收后再开放。后续可选 270M 需要独立空间和新索引，不能在内存不足时自动替换 Harrier 0.6B。
