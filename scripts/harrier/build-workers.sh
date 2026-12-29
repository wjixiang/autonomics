#!/usr/bin/env bash
# Stage both local workers beside the gateway that will actually run them.
set -euo pipefail

gateway=${1:?Usage: build-workers.sh path/to/autonomics [extra CMake options...]}
shift
if [[ ! -f "$gateway" || ! -x "$gateway" ]]; then
  echo "Build the gateway first. No executable at $gateway" >&2
  exit 1
fi
dest=$(cd "$(dirname "$gateway")" && pwd -P)
root=$(cd "$(dirname "$0")/../.." && pwd -P)
stage=$(mktemp -d "$dest/.embed-workers.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
export CMAKE_BUILD_PARALLEL_LEVEL=${CMAKE_BUILD_PARALLEL_LEVEL:-4}
suffix=
if [[ "$gateway" == *.exe ]]; then suffix=.exe; fi

for kind in cpu gpu; do
  build="$root/target/embed-$kind"
  gpu=OFF
  worker=autonomics-embed-worker
  if [[ "$kind" == gpu ]]; then
    gpu=ON
    worker+=-gpu
  fi
  cmake -S "$root/crates/embedding-runtime/native" -B "$build" "$@" \
    -DCMAKE_BUILD_TYPE=Release -DAUTONOMICS_EMBED_GPU="$gpu"
  cmake --build "$build" --config Release --target "$worker"
  cmake --install "$build" --config Release --prefix "$stage" --component worker
  test -x "$stage/bin/$worker$suffix"
done

# Replace only complete binaries, even if a worker is currently in use.
for worker in autonomics-embed-worker autonomics-embed-worker-gpu; do
  mv -f "$stage/bin/$worker$suffix" "$dest/"
done
echo "Installed CPU and GPU workers in $dest"
