#!/bin/bash
# Linux x86_64 benchmark. Keep the CPU measurements separate from GPU work.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export PYTHON=${PYTHON:-.venv/bin/python}
export HARRIER_DATA=${HARRIER_DATA:-$PWD} TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=8
export CORES=${CORES:-0,2,4,6,8,10,12,14}
export PYTHONOPTIMIZE=0 HARRIER_THREADS=8
export LD_LIBRARY_PATH="$PWD/cudart-llama-b13729-bin-ubuntu-cuda-12.8-x64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
(cd "$HARRIER_DATA" && sha256sum -c "$here/data.sha256" && sha256sum -c "$here/model.sha256")
"$PYTHON" "$here/token_check.py" 2>token.log
for mode in reference q8_0 f16; do
  taskset -c "$CORES" "$PYTHON" "$here/consistency.py" "$mode" 2>"$mode.cpu.log"
done
bash "$here/cpu.sh"
if [ "${GPU:-0}" = 1 ]; then
  for mode in q8_0 f16; do
    "$PYTHON" "$here/benchmark.py" "$mode" 2>"$mode.gpu.log"
  done
  "$PYTHON" "$here/report.py" "$here/../../docs/benchmarks/harrier-embedding-baseline-linux.json" | tee summary.json
else
  echo 'CPU trials finished. GPU quality checks and release gate were not run.'
fi
