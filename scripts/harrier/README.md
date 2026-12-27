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
