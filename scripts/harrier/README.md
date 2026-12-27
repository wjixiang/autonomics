# Harrier 0.6B GGUF 转换和回归测试

本目录为 [PR1](../../docs/design/harrier-embedding-implementation_zh.md) 的离线实验工具。原生程序仅供测试，读取可信的 token ID 帧。产品运行时不依赖这里的 Python 环境。模型和第三方二进制只放在独立工作目录。

## 复现

使用 Linux x86_64、Python 3.12、uv、hf、curl、tar、unzip、g++ 和 Bash。完整检索需要支持 CUDA 12.8 的 NVIDIA 驱动。准备阶段会下载固定版本的模型、测试集、llama.cpp 和 Python 依赖。请在仓库根目录启动，使用新建的空目录，给权重、环境和中间产物预留至少 12 GiB。

```bash
set -eu
tools="$PWD/scripts/harrier"
mkdir -p target
work=$(mktemp -d "$PWD/target/harrier-pr1.XXXXXXXX")
cd "$work"
export GPU=1
export CORES=0,2,4,6,8,10,12,14
bash "$tools/prepare.sh"
bash "$tools/data.sh"
.venv/bin/python "$tools/test_report.py"
bash "$tools/validate.sh"
```

CORES 为本机的 8 个性能核，异机需按实际拓扑修改。GPU=0 仅下载 CPU 发行包，跳过完整语料质量回归，仍可验证分词、向量和 CPU 性能。下载之后可断网复跑 validate.sh。下载产物按脚本和 sha256 文件核对，模型 revision 见 MODEL-LICENSE.txt。未验证 Windows、macOS 和其他 CPU 后端。

## 检查范围

- 转换程序使用 llama.cpp b13729 的源码和同版本 Linux 发行包。从官方 safetensors 转换 F16，再调用 llama-quantize 生成 Q8_0。权重之外还需保存同修订 tokenizer.json。禁止直接套用对话模板。
- 测试 worker 每帧以 32 位小端有符号整数给出序列数和逐序列的长度与 token ID，返回顺序固定的 1024 维 f32。长度限制为 512，必须以 151643 结束。原始分词参考使用官方 tokenizer.json，避免重复追加特殊 token。token_check.py 独立验证 GGUF 内嵌分词器，先测原始字符串，再测 NFC。诊断用例 243 是分解的重音字符。
- CPU 每批最多 4 条、合计 1024 token，4 个独立上下文槽，每槽 512 token。probe-isolated 的可选参数 --shared 用于调查共享 KV 的数值偏差。GPU 批量质量测试使用统一缓存，64 序列、总计 2048 token。每帧清空上次的上下文，按序列读取最后一个有效位置并做 L2 归一化。
- consistency.py 的参考是原始权重 CPU FP32。240 条中英文查询和 16 条边界输入分别用单条、按长度组批、逆序后重新组批测量。超过上限时只为基准截断并保留末尾特殊 token。真实建库应重新切分。
- benchmark.py 沿用 [原评测](../../docs/benchmarks/harrier-embedding-baseline-linux.json) 的指令、文档顺序和评分。SciFact 的 5,183 篇标题摘要和 NeuCLIR 的 27,397 个中文标题各只编码一遍。NeuCLIR 候选是所有问题被评审文献的并集。所有问题都在对应全候选集做余弦精排，线性增益、同分按来源顺序，未标记按零分。输出按查询保存 nDCG@10、Recall@10、Recall@50。英文问题查中文标题不代表反方向。
- performance.py 从创建进程到收到 READY 为加载时间。计时包含分词、进程通信、推理与返回，不包含数据库。查询预热 6 次再计 60 次，文档预热 1 批再计 8 批，每批 4 篇，最多 256 token/篇。各配置独立运行 3 轮。RSS 只统计原生进程，包括映射页和 KV，不含 Python 驱动、索引、GPU。首次冷读盘时间不作承诺。
- report.py 将原生测试记录和 GPU 质量结果与固定基线比较。先输出 JSON，再按 Q8 门槛设置退出状态；1 表示至少一个指标未通过或脚本错误，先检查 summary.json 和日志。耗时、RSS、吞吐量仅是本机参考。F16 作为转换对照，不作为 Q8 的放行条件。

## 结果复核

在已有完整逐查询和 CPU 记录的目录中，可用以下命令仅重算报告，无需下载权重。Python 环境需包含 NumPy。

```bash
python3 "$tools/report.py" "$tools/../../docs/benchmarks/harrier-embedding-baseline-linux.json" > summary.json
```

额外的单轮 16 物理核诊断使用下列命令。该结果单独保存，不影响 8 核门槛。

```bash
HARRIER_DATA="$PWD" HARRIER_THREADS=16 OMP_NUM_THREADS=16 OPENBLAS_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false CUDA_VISIBLE_DEVICES="" \
  taskset -c 0,2,4,6,8,10,12,14,16-23 .venv/bin/python "$tools/performance.py" q8_0 16
```

## PR6 发布验证

发行矩阵分别读取 GitHub 仓库变量 `HARRIER_LINUX_X64`、`HARRIER_MACOS_ARM64`、`HARRIER_WINDOWS_X64`。只有值为 `open` 才以开放策略构建。其余值关闭新安装。开放时设置 `AUTONOMICS_EMBEDDING_MIRROR` 为不带凭据、无需重定向的 HTTPS 目录，提供固定摘要的两个文件。该变量只注入验证步骤，用户端需配置自己的镜像或离线包。每个构建保留独立的验证 JSON，失败时该构建不能进入发布阶段。审批开放前需审阅质量、性能、容量和平台实测。GitHub 变量变化只影响后续构建。已分发版本可通过网关启动环境的 `AUTONOMICS_HARRIER_STOP_INSTALLS` 暂停，设置任意值即生效。直接从源码编译时，可用 `AUTONOMICS_HARRIER_ROLLOUT=closed` 验证关闭策略，未设置时支持的平台允许开发测试。

从仓库根目录运行下列命令。Python 3.12 的标准库足以运行包验证与容量测试。请指定可容纳解包、暂存、模型和数据库的临时文件系统。以下示例使用本地开发包，正式验收使用对应平台的发布归档。

```bash
export TMPDIR="$PWD/target/pr6/tmp"
mkdir -p "$TMPDIR"
tools=scripts/harrier
archive=target/pr6/autonomics-x86_64-unknown-linux-gnu.tar.gz
assets=target/pr3/package
python3 "$tools/test_package_smoke.py"
python3 "$tools/package_smoke.py" "$archive" target/pr6/archive.json --package "$assets"
# 关闭策略的包用 --closed 替代 --package 及其参数
python3 "$tools/release_capacity.py" "$archive" "$assets" target/pr6/capacity.json
```

容量测试默认创建 1 万 Wiki、10 万文献，使用 4 客户端。预热后每组 100 次，比较同一包绑定前后的关键词 P95，任一库超过 1.05 倍返回非零。可用 `--wiki 8 --bib 8 --rounds 8` 验证流程。小样本不能作为容量门槛结果。状态目录增量包含数据库日志，不等同于纯向量大小。

质量测试复用 PR1 环境与三份 `q8_0.*.json`，另需本地 Qwen3-Embedding-0.6B 原始权重目录。基准逐题分数在 `paired_reference.json`，均值与原报告校验。以下变量按实际目录调整。worker 测试读取 PR1 的 CPU 参考矩阵、最终安装包的分词器和同版原生进程。门槛失败仍写入报告。

```bash
export HARRIER_DATA="$PWD/target/embedding-trial"
export HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1
py="$HARRIER_DATA/venv/bin/python"
taskset -c 0,2,4,6,8,10,12,14 "$py" "$tools/release_worker.py" \
  target/pr3/dist/bin/autonomics-embed-worker "$assets" "$HARRIER_DATA/pr1/reference.npy" target/pr6/worker.json
"$py" "$tools/release_quality.py" "$HARRIER_DATA" target/pr6/quality "$assets" "$archive" target/pr6/quality.json
```

[本轮结果和未通过项](../../docs/benchmarks/harrier-pr6_zh.md)

## Linux CPU 尾延迟和大库复现

`worker_latency.py` 预先分词，直接向常驻原生进程发送固定序列，记录每次响应墙钟时间和进程 CPU 时间。默认每轮前 6 条用于预热，随后 60 条计入分位数，共 3 轮。比较旧、新二进制时使用相同 CPU 集合，避免两个测试同时抢占同一组核。用不带 taskset 的命令再检查应用默认的 CPU 选择。完整分词、向量一致性与 4×256 吞吐仍用上面的 `release_worker.py` 验证。

```bash
export HARRIER_TEST_DIR="$PWD/target/pr3"
worker="$HARRIER_TEST_DIR/worker/autonomics-embed-worker"
python3 "$tools/test_worker_affinity.py"
python3 "$tools/test_capacity.py"
"$py" "$tools/worker_latency.py" "$worker" "$assets/harrier-q8_0.gguf" target/pr6/latency.json
```

容量工具有两个相互独立的选项。

- `--bulk` 用固定的英文合成短文本在临时目录初始化 SQLite 源库，启动应用完成迁移。跳过逐条 HTTP 导入，文献、Wiki 均使用应用自身的建索引流程。若只测一个库，把另一个库的数量设为 0。
- `--fixture FILE` 仅供 Linux 评测。用 PR1 GPU probe 和相同 Q8 文件预生成文档向量，建库时按完整 token 序列的 SHA-256 查找，缺失即失败。仅临时解包目录在索引阶段使用回放进程。检索前卸载回放进程并恢复包内原生 CPU 进程。报告中的 `index_driver=replay` 表示建库用时不含向量计算，包含模型文件校验、分词、进程通信及索引持久化。省略该参数即可完整使用 CPU 建库。两类数据分开比较。

从仓库根目录执行，`work` 指向已准备好 PR1 GPU probe 与同版 Q8 权重的目录，`archive` 指向待测 CLI 压缩包。按上一节设置环境变量。向量文件只允许新建，不覆盖旧文件。

```bash
root="$PWD"
fixture="$root/target/pr6/capacity.bin"
export LD_LIBRARY_PATH="$HARRIER_DATA/pr1/cudart-llama-b13729-bin-ubuntu-cuda-12.8-x64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
(
  cd "$work"
  "$py" "$root/$tools/capacity_vectors.py" "$fixture"
  "$py" "$root/$tools/capacity_vectors.py" "$fixture" --verify "$worker"
)
python3 "$tools/release_capacity.py" "$archive" "$assets" target/pr6/large.json --bulk --fixture "$fixture"
python3 "$tools/release_capacity.py" "$archive" "$assets" target/pr6/only-wiki.json --bulk --fixture "$fixture" --wiki 10000 --bib 0 --rounds 300
python3 "$tools/release_capacity.py" "$archive" "$assets" target/pr6/cpu-control.json --bulk --wiki 128 --bib 256 --rounds 24
```

[CPU 与大库实测报告](../../docs/benchmarks/harrier-capacity_zh.md)
