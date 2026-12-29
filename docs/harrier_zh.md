# Harrier 本地语义检索

关键词检索无需模型。查编号、年份、精确短语时可以继续用关键词。希望用中文问题找英文内容，或用同义词找笔记时，可以启用混合检索。两个库分别授权，共用网关的一份模型。安装本身不会触发建库，也不会替换已有 Ollama 配置。

## 安装与自检

1. 打开系统设置中的 **Harrier OSS v1 0.6B**。先确认平台已开放安装且原生推理进程可用。x86_64 处理器需要 AVX2、BMI2、FMA、F16C 和 SSE4.2。若缺少进程，请重新安装同版本的完整应用包。若显示暂停新安装，可以继续使用已有模型和关键词检索。
2. 模型为可选的 Q8_0 包，约 651 MB。安装时需额外留出暂存文件、下载副本和索引空间。默认会通过 HTTPS 自动从固定修订的 Hugging Face 公共仓库 `wjixiang/harrier-oss-v1-0.6b-gguf` 下载（支持通过 `HF_ENDPOINT` 指定 Hugging Face 镜像站，或设置 `HF_HUB_OFFLINE=1` 关闭自动下载）。管理员也可在启动网关前设置 `AUTONOMICS_EMBEDDING_MIRROR` 覆盖下载地址；离线安装时，可将同版本的 `harrier-q8_0.gguf` 与 `tokenizer.json` 放入网关状态目录的 `embeddings/inbox/`（该目录存在时优先使用本地文件）。所有来源的文件都会与内置摘要严格校验，原始 Transformers 权重无法直接使用。
3. 点击安装，等待就绪后运行自检。网关会校验大小、SHA-256 和实际推理结果。失败时检查文件、剩余磁盘和进程版本。安装成功后可移走 inbox 的副本，检索无需联网或启动 Ollama。

运行中的网关也支持以下命令。安装为异步操作，状态就绪后再自检。

```sh
autonomics embedding status
autonomics embedding install
autonomics embedding status
autonomics embedding probe
```

## 确认推理设备

在 **设置 → 语义嵌入 → 内置模型** 中选择「自动（优先 GPU）」或「仅使用 CPU」。点击「运行自检」可查看本次实际使用的设备。也可运行 `autonomics embedding status` 查看 `active_device`，空闲卸载后该字段为空。GPU 推理时，分词和写入索引仍会使用 CPU。

若 `gpu_fallback` 为 `gpu_worker_missing`，请安装完整应用包，或在正在使用的网关旁[构建并安装两个推理组件](../crates/embedding-runtime/README.md)。自动模式会在下一批尝试 GPU。若显卡驱动或推理出错，修复后可依次运行 `autonomics embedding unload` 和 `autonomics embedding probe` 重新检测。切换设备无需重建索引。

## 分别启用

- **文献库**中打开托管语义索引，先选择题名和摘要，按需勾选批注、全文。核对预览的范围和预计用量再确认。迁移旧库时，只有确实允许构建期间继续访问旧服务时才勾选该选项。建库完成后用主题问题搜索，保留需要精确匹配的条件，点击命中查看原文。
- **Wiki** 侧栏打开语义索引，选择 Markdown 和需要的笔记，预览并确认。就绪后启用混合查询，点击证据跳转到对应词条或卡片。共享卡片修改后等待索引更新，若提示内容变化请重新搜索。命令行可用 `autonomics embedding index plan` 预览，用 `autonomics embedding index enable --plan-id <ID> --revision <REV>` 确认。版本冲突时重新预览。

## 停用和恢复

索引未就绪或权限失效时，可显式切回关键词。停用会停止该库的语义检索，保留已有内容和索引。恢复时确认当前库和授权，等待状态就绪。切换工作区后重新检查各库状态。清除索引会导致下次重新计算，日常回退无需清除。

`autonomics embedding unload` 释放推理进程，下次请求会重新加载。卸载模型前先检查引用和运行状态，仍被库引用时会拒绝卸载。管理员如需暂停新安装，可在网关环境设置 `AUTONOMICS_HARRIER_STOP_INSTALLS=1` 后重启。恢复时移除此变量并重启，发行包自身也必须已经开放安装。

[发行验证与局限](benchmarks/harrier-pr6_zh.md) · [模型许可证](../scripts/harrier/MODEL-LICENSE.txt)
