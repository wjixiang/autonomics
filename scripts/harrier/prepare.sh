#!/bin/bash
# Run in an empty working directory on Linux x86_64.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tag=b13729
commit=a7309679fed956cbe27856a5e013835b8c658db5
model=harrier-oss-v1-0.6b
revision=f9b9dc8d367d443f2479d27aa5d8d2850c0774ee
release="https://github.com/ggml-org/llama.cpp/releases/download/$tag"
fetch() {
  if [ ! -e "$2" ]; then
    curl -fLsS --retry 3 "$1" -o "$2.partial"
    mv "$2.partial" "$2"
  fi
  echo "$3  $2" | sha256sum -c -
}
hf download "microsoft/$model" --revision "$revision" --local-dir "$model"
sha256sum -c "$here/model.sha256"
fetch "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/$commit" src.tar.gz c8ef6ef1ea1853083e6ab91eb1e0368bcb231858de091af71ccdd2bdee3224c4
fetch "$release/llama-$tag-bin-ubuntu-x64.tar.gz" cpu.tar.gz 13beb4f4e63e957da0488131eaf19358097f2870ecb690e42eac845575c65d9e
for dir in src cpu; do
  mkdir -p "$dir"
  tar -xf "$dir.tar.gz" -C "$dir" --strip-components=1
done
if [ "${GPU:-0}" = 1 ]; then
  fetch "$release/llama-$tag-bin-ubuntu-cuda-12.8-x64.tar.gz" gpu.tar.gz 9051915e45dde7258272131c896548670a91446954d74317fa64336bec9398f5
  fetch "$release/cudart-llama-$tag-bin-ubuntu-cuda-12.8-x64.tar.gz" cuda.tar.gz 59f4ef4c65378beeb4264d16f1bbadff3fd0d22da1a475bf94ea3128a044acf2
  tar -xf gpu.tar.gz
  tar -xf cuda.tar.gz
fi
uv venv --python 3.12 .venv
py=.venv/bin/python
uv pip install --python "$py" torch==2.8.0 --index-url https://download.pytorch.org/whl/cpu
uv pip install --python "$py" transformers==4.57.6 tokenizers==0.22.2 numpy==2.5.5 psutil==7.2.2 \
  sentencepiece==0.2.3 protobuf==7.37.1 xxhash==4.1.0
bash "$here/build-probe.sh"
OMP_NUM_THREADS=8 "$py" src/convert_hf_to_gguf.py "$model" --outfile harrier-f16.gguf --outtype f16
cpu/llama-quantize harrier-f16.gguf harrier-q8_0.gguf Q8_0 8
sha256sum harrier-*.gguf
