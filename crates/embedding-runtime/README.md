# Harrier 本地运行时

Gateway 按需启动一个推理进程，默认优先使用 GPU。安装模型不会启用任何库的语义索引。旧 Ollama 设置继续独立工作。

## 构建

发布工作流使用独立 CMake 目标。开发时在仓库根目录运行以下命令。首次配置会获取固定 SHA-256 的 llama.cpp 源码。离线构建可传入 `-DFETCHCONTENT_SOURCE_DIR_LLAMA_CPP=/absolute/path/to/verified/source` 指定已验证的源码。

```sh
cmake -S crates/embedding-runtime/native -B target/pr3/worker -DCMAKE_BUILD_TYPE=Release
cmake --build target/pr3/worker --config Release --target autonomics-embed-worker --parallel 4
cmake --install target/pr3/worker --prefix target/pr3/dist --component worker --config Release
npm --prefix apps/gui run build:gateway
cargo build --locked -p autonomics
cp target/pr3/dist/bin/autonomics-embed-worker* target/debug/
```

GPU 组件独立构建，缺少显卡驱动或 Vulkan 加载器时，CPU 组件仍可启动。Linux 和 Windows 构建需要 Vulkan 开发文件，macOS 使用 Metal。Vulkan 构建还会下载固定版本的 Shaderc 及其依赖，可通过 `GGML_VULKAN_SHADERC_SOURCE_DIR` 指定本地完整源码。

```sh
cmake -S crates/embedding-runtime/native -B target/embed-gpu -DCMAKE_BUILD_TYPE=Release -DAUTONOMICS_EMBED_GPU=ON
cmake --build target/embed-gpu --config Release --target autonomics-embed-worker-gpu --parallel 4
cmake --install target/embed-gpu --prefix target/pr3/dist --component worker --config Release
cp target/pr3/dist/bin/autonomics-embed-worker-gpu* target/debug/
```

网关只运行自身可执行文件同目录下的 `autonomics-embed-worker` 和 `autonomics-embed-worker-gpu`（Windows 带 `.exe`）。模型目录不能提供代码。x86_64 需要 AVX2、F16C、FMA、BMI2 和 SSE4.2。安装包包含 worker 和许可文件，模型单独提供。

## 设备选择和索引管理

在「设置 → 语义嵌入」中分别管理 Wiki 和文献库的索引。在 Harrier 卡片选择「自动（优先 GPU）」或「仅使用 CPU」。切换设备会等待当前批次完成并释放旧进程，下一批请求按新设置加载。设备偏好存入网关状态目录的 `embeddings/device.json`，不改变模型版本、库授权或索引。安装自检使用 CPU。点击「运行自检」可以检查当前设备。

`PUT /api/v1/embedding/runtime` 接收 `{"device_preference":"auto"}` 或 `{"device_preference":"cpu"}`。同一路径的 GET 返回设备偏好、GPU 组件是否存在（`gpu_worker_available`）、当前设备（`active_device`，空闲卸载后为空）和最近的回退原因（`gpu_fallback`）。自动模式下，GPU 组件加载失败或推理出错会改用 CPU 重试一次，后续批次复用 CPU 进程。卸载后再次加载时会重新尝试 GPU。

## 安装和操作

1. 默认会直接从固定提交的公共 Hugging Face 仓库 `wjixiang/harrier-oss-v1-0.6b-gguf`（修订 `fc8db57e318b11d161b1de20339c1b95d0c24f35`）通过 HTTPS 自动下载 `harrier-q8_0.gguf` 与 `tokenizer.json`（合计 650,877,497 字节）。支持设置 `HF_ENDPOINT` 切换 Hugging Face 镜像站，或设置 `HF_HUB_OFFLINE=1` 禁用默认在线下载。
2. 也可在网关状态目录下创建 `embeddings/inbox/` 放入上述两份文件（存在 inbox 时只使用离线文件，安装会创建独立副本，卸载保留来源文件），或由管理员在网关启动前设置 `AUTONOMICS_EMBEDDING_MIRROR` 为自定义 HTTPS 基础地址（优先级高于 Hugging Face）。下载强制 HTTPS、最多跟随 5 次重定向，连接中断时在同一任务内凭强 ETag 和 Content-Range 续传，最多五次。
3. 启动网关，在系统设置的嵌入页使用 Harrier 卡片，或在另一个终端运行以下命令。

```sh
autonomics embedding status
autonomics embedding install
autonomics embedding probe
autonomics embedding unload
autonomics embedding uninstall
```

安装命令输出任务 ID 并等待结束。另一个终端可运行 `autonomics embedding cancel <job-id>`。关闭 CLI 不取消网关任务。任务状态只保留当前进程的最近一次安装，网关重启后重新提交。下次安装会清理同一产物未发布的临时目录。成功产物按权重摘要寻址，重启后可直接使用。只信任程序内置的模型目录，镜像和离线包都不能更新目录。外部签名目录、发布密钥轮换及跨重启的下载续传尚未接入。

安装先检查空间，复制到同盘暂存区，校验两个文件的长度和 SHA-256，再执行分词、单条和反序批量一致性检查。冷启动重新校验摘要。安装、推理和删除共享同一份状态目录锁。卸载会检查当前宿主注册的 Wiki 与文献库，存在 v2 绑定时拒绝删除。

## 推理和诊断

父进程使用 tokenizers 0.22.2 和固定 tokenizer.json，最长 512 token，包含末尾 151643，超长直接报错。领域入口负责渲染指令。子进程环境不继承应用凭据。小端二进制帧以 u32 字数开头，握手包含协议号、构建号、维度、单条长度、序列数、总长度与 EOT。请求和响应核对请求号、数量和批内序号。超时由父进程控制。子进程清空 KV 并分别指定各序列的位置，最后有效 token 的输出经 L2 归一化后返回。

查询队列 16，建库队列 8，连续 8 个查询后优先调度一个待处理建库批次。每个请求批次最多 4 条，按 1024 token 总量再分批。CPU 加载上限 120 秒，GPU 加载上限 45 秒，查询 15 秒，建库 60 秒。取消等待会跳过尚未执行的请求，在途响应由调度器读完后丢弃。连续三次运行故障后暂停 30 秒。默认空闲 300 秒卸载。状态返回设备信息、进程号、计数、错误类别和安装进度，不返回输入或向量。

## 离线集成测试

将上述两份输入放入 `target/pr3/package/`，将构建的 worker 放在 `target/pr3/worker/`。测试使用独立临时状态目录，不操作用户安装。

```sh
HARRIER_TEST_DIR="$PWD/target/pr3" cargo test --locked -p embedding-runtime -- --include-ignored --skip huggingface_download_lifecycle --nocapture
cargo test --locked -p gateway --test embedding_profiles
```

### Linux x86_64 实测记录

使用 PR1 的 Q8_0 文件，Rust 测试构建、CMake Release CPU worker、8 线程，在临时目录执行两次独立安装。机器同时有其他 Cargo 构建，磁盘负载波动明显。下表是单次功能测试耗时，不作为稳定吞吐量或发布门槛。

| 场景 | 第一次 | 第二次 |
|---|---:|---:|
| 复制、校验、试跑和发布 | 69.08 s | 20.89 s |
| 首条输入，含重新校验、加载和推理 | 8.31 s | 8.26 s |
| 同进程三条短文本批量推理 | 122.8 ms | 107.6 ms |

两轮单条与混合批次同一文本的余弦相似度均为 0.9999995。英文 single cell RNA sequencing 与中文单细胞 RNA-seq 的相似度为 0.8542，与无关金价句子的相似度为 0.2615。此样本只验证端到端推理，未测量库级检索增益。测试还会主动终止本次临时 worker，验证下次调用可重启，并用 2 秒空闲阈值检查自动卸载。HTTPS 续传逻辑通过本地 HTTP 断流夹具验证，未访问生产镜像。尚未在 Windows 和 macOS 上执行实机验收。
