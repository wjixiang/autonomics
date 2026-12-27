#!/bin/bash
set -eu
for backend in cpu llama-b13729; do
  [ -d "$backend" ] || continue
  g++ -O3 -std=c++17 -Wall -Wextra -Isrc/include -Isrc/ggml/include "$(dirname "$0")/probe.cpp" \
      -L"$backend" -Wl,-rpath,'$ORIGIN' -lllama -lggml -lggml-base -o "$backend/probe-isolated"
done
g++ -O3 -std=c++17 -Wall -Wextra -Isrc/include -Isrc/ggml/include "$(dirname "$0")/tokenize.cpp" \
    -Lcpu -Wl,-rpath,'$ORIGIN' -lllama -lggml -lggml-base -o cpu/tokenize
