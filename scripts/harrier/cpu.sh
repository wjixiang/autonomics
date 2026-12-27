#!/bin/bash
set -eu
export HARRIER_THREADS=8 OMP_NUM_THREADS=8 CUDA_VISIBLE_DEVICES="" TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1
for item in q8_0:1 f16:1 f16:2 q8_0:2 q8_0:3 f16:3; do
  taskset -c "${CORES:-0,2,4,6,8,10,12,14}" "${PYTHON:-.venv/bin/python}" "$(dirname "$0")/performance.py" "${item%:*}" "${item#*:}" 2>"$item.log"
done
