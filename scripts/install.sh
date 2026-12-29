#!/usr/bin/env bash
set -euo pipefail

repo=${AUTONOMICS_REPO:-wjixiang/autonomics}
version=${AUTONOMICS_VERSION:-latest}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

mode=
update=false
for option in "$@"; do
  case "$option" in
    --help|-h)
      printf 'Usage: install.sh [--server | --desktop] [--update]\n'
      printf 'Server mode installs the command-line gateway and is the default.\n'
      printf 'Desktop mode installs the app with a bundled gateway.\n'
      printf 'Set AUTONOMICS_VERSION to choose a release tag. Use --update for an existing installation.\n'
      exit 0
      ;;
    --server|--desktop)
      [[ -z "$mode" ]] || die "choose one of --server or --desktop"
      mode=${option#--}
      ;;
    --update) update=true ;;
    *) die "unknown argument: $option" ;;
  esac
done
mode=${mode:-server}

repo_pattern='[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*'
[[ "$repo" =~ ^$repo_pattern$ ]] || die "invalid AUTONOMICS_REPO: $repo"

case "$version" in
  latest) ;;
  *[!A-Za-z0-9._-]* | '') die "invalid AUTONOMICS_VERSION: $version" ;;
esac

os=$(uname -s)
machine=$(uname -m)

case "$os" in
  Linux) os=unknown-linux-gnu ;;
  Darwin) os=apple-darwin ;;
  *) die "unsupported operating system: $os" ;;
esac

case "$machine" in
  x86_64 | amd64) machine=x86_64 ;;
  aarch64 | arm64) machine=aarch64 ;;
  *) die "unsupported CPU architecture: $machine" ;;
esac

target="$machine-$os"

case "$target" in
  x86_64-unknown-linux-gnu | aarch64-apple-darwin) ;;
  *) die "no prebuilt binary for $target; see the README for a source build" ;;
esac

if [[ "$mode" == desktop ]]; then
  asset="autonomics-desktop-$target.tar.gz"
  if [[ "$os" == apple-darwin ]]; then
    install_dir=${AUTONOMICS_INSTALL_DIR:-"$HOME/Applications"}
    launcher_name='Autonomics ARE.app'
  else
    install_dir=${AUTONOMICS_INSTALL_DIR:-"${XDG_DATA_HOME:-"$HOME/.local/share"}/autonomics/desktop"}
    launcher_name=launch
  fi
  if $update && [[ ! -e "$install_dir/$launcher_name" ]]; then
    die "no desktop installation found at $install_dir/$launcher_name"
  fi
else
  asset="autonomics-$target.tar.gz"
  install_dir=${AUTONOMICS_INSTALL_DIR:-"$HOME/.local/bin"}
  if $update && [[ ! -x "$install_dir/autonomics" || ! -f "$install_dir/autonomics" ]]; then
    die "no server installation found at $install_dir/autonomics"
  fi
fi

for command in curl tar install cmp; do
  command -v "$command" >/dev/null 2>&1 || die "$command is required"
done

if command -v sha256sum >/dev/null 2>&1; then
  checksum_command=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  checksum_command=(shasum -a 256)
else
  die "sha256sum or shasum is required"
fi

download=(curl --proto '=https' --proto-redir '=https' --fail --location
  --retry 3 --retry-delay 2 --silent --show-error)
release_repo=$repo
if [[ "$version" == latest ]]; then
  release_url=$("${download[@]}" --output /dev/null --write-out '%{url_effective}' \
    "https://github.com/$repo/releases/latest") || die "could not resolve the latest release"
  release_pattern="^https://github[.]com/($repo_pattern)/releases/tag/([A-Za-z0-9._-]+)$"
  [[ "$release_url" =~ $release_pattern ]] || die "unexpected release URL: $release_url"
  release_repo=${BASH_REMATCH[1]}
  version=${BASH_REMATCH[2]}
fi
[[ "$version" != . && "$version" != .. ]] || die "invalid release tag: $version"
release_base="https://github.com/$release_repo/releases/download/$version"

temporary_dir=$(mktemp -d "${TMPDIR:-/tmp}/autonomics-install.XXXXXX")
staging_dir=
entry_staging_dir=
desktop_lock=
cleanup() {
  rm -rf "$temporary_dir"
  if [[ -n "$staging_dir" ]]; then
    rm -rf "$staging_dir"
  fi
  if [[ -n "$entry_staging_dir" ]]; then
    rm -rf "$entry_staging_dir"
  fi
  if [[ -n "$desktop_lock" ]]; then
    rmdir "$desktop_lock"
  fi
}
trap cleanup EXIT

"${download[@]}" "$release_base/SHA256SUMS" -o "$temporary_dir/SHA256SUMS"
"${download[@]}" "$release_base/$asset" -o "$temporary_dir/$asset"

expected_checksum=$(awk -v file="$asset" '{gsub(/^\*/, "", $2)} $2 == file {print $1}' "$temporary_dir/SHA256SUMS")
actual_checksum=$("${checksum_command[@]}" "$temporary_dir/$asset" | awk '{print $1}')

[[ "$expected_checksum" =~ ^[[:xdigit:]]{64}$ ]] || die "checksum entry not found for $asset"
[[ "$actual_checksum" == "$expected_checksum" ]] || die "checksum mismatch for $asset"

install_desktop() {
  mkdir -p "$install_dir"
  install_dir=$(cd "$install_dir" && pwd -P)
  local lock_path="$install_dir/.autonomics-desktop-lock"
  mkdir "$lock_path" 2>/dev/null || die "another desktop installation is using $install_dir"
  desktop_lock=$lock_path
  local launcher="$install_dir/$launcher_name"
  if [[ -e "$launcher" && ! -L "$launcher" ]]; then
    die "desktop launcher already exists at $launcher"
  fi

  local releases="$install_dir/.autonomics-desktop-releases"
  local release_dir="$releases/$version-$actual_checksum"
  if [[ "$os" == apple-darwin ]]; then
    release_dir+=.app
  fi
  mkdir -p "$releases"
  staging_dir=$(mktemp -d "$install_dir/.autonomics-install.XXXXXX")
  if [[ ! -d "$release_dir" ]]; then
    mkdir "$staging_dir/bundle"
    tar -xzf "$temporary_dir/$asset" -C "$staging_dir/bundle"
    shopt -s nullglob
    local candidates
    if [[ "$os" == apple-darwin ]]; then
      candidates=("$staging_dir"/bundle/*-darwin-arm64/*.app)
      [[ ${#candidates[@]} == 1 && -x "${candidates[0]}/Contents/Resources/autonomics" ]] ||
        die "archive does not contain an app with a bundled gateway"
      mv "${candidates[0]}" "$release_dir"
    else
      candidates=("$staging_dir"/bundle/*-linux-x64)
      [[ ${#candidates[@]} == 1 && -x "${candidates[0]}/resources/autonomics" ]] ||
        die "archive does not contain a desktop bundle with a gateway"
      local name=${candidates[0]##*/}
      local executable=${name%-linux-x64}
      [[ -x "${candidates[0]}/$executable" ]] || die "archive does not contain the desktop executable"
      ln -s "$executable" "${candidates[0]}/.autonomics-launch"
      mv "${candidates[0]}" "$release_dir"
    fi
  fi

  if [[ "$os" == apple-darwin ]]; then
    ln -s "$release_dir" "$staging_dir/launcher"
    mv -fh "$staging_dir/launcher" "$launcher"
  else
    local applications="${XDG_DATA_HOME:-"$HOME/.local/share"}/applications"
    mkdir -p "$applications"
    entry_staging_dir=$(mktemp -d "$applications/.autonomics-entry.XXXXXX")
    local command_path=$launcher
    command_path=${command_path//\\/\\\\}
    command_path=${command_path//\"/\\\"}
    command_path=${command_path//\$/\\\$}
    command_path=${command_path//\`/\\\`}
    command_path=${command_path//%/%%}
    command_path=${command_path//\\/\\\\}
    printf '[Desktop Entry]\nType=Application\nName=Autonomics ARE\nExec="%s"\nTerminal=false\nCategories=Science;\n' \
      "$command_path" > "$entry_staging_dir/autonomics-are.desktop"
    ln -s "$release_dir/.autonomics-launch" "$staging_dir/launcher"
    mv -fT "$staging_dir/launcher" "$launcher"
    mv -fT "$entry_staging_dir/autonomics-are.desktop" "$applications/autonomics-are.desktop"
  fi
  printf 'Installed Autonomics ARE desktop %s at %s\n' "$version" "$launcher"
}

if [[ "$mode" == desktop ]]; then
  install_desktop
  exit 0
fi

tar -xzf "$temporary_dir/$asset" -C "$temporary_dir"
[[ -f "$temporary_dir/autonomics" ]] || die "archive does not contain autonomics"

mkdir -p "$install_dir"
[[ ! -d "$install_dir/autonomics" ]] || die "installation path is a directory: $install_dir/autonomics"
staging_dir=$(mktemp -d "$install_dir/.autonomics-install.XXXXXX")
install -m 0755 "$temporary_dir/autonomics" "$staging_dir/autonomics"
# Older release archives include a separate PDF extraction runtime.
if [[ -d "$temporary_dir/zotero-extractor" ]]; then
  mv "$temporary_dir/zotero-extractor" "$staging_dir/zotero-extractor"
fi

if ! "$staging_dir/autonomics" --help >/dev/null; then
  die "the $version binary cannot run on this system"
fi

# Repair an incomplete installation even when the CLI itself is unchanged.
if [[ -f "$temporary_dir/autonomics-embed-worker" ]]; then
  [[ -d "$temporary_dir/embedding-licenses" ]] || die "missing embedding licenses"
  install -m 0755 "$temporary_dir/autonomics-embed-worker" "$staging_dir/autonomics-embed-worker"
  mkdir -p "$install_dir/embedding-licenses"
  cp -R "$temporary_dir/embedding-licenses/." "$install_dir/embedding-licenses/"
  mv -f "$staging_dir/autonomics-embed-worker" "$install_dir/autonomics-embed-worker"
  if [[ -f "$temporary_dir/autonomics-embed-worker-gpu" ]]; then
    install -m 0755 "$temporary_dir/autonomics-embed-worker-gpu" "$staging_dir/autonomics-embed-worker-gpu"
    mv -f "$staging_dir/autonomics-embed-worker-gpu" "$install_dir/autonomics-embed-worker-gpu"
  fi
fi
if [[ -d "$staging_dir/zotero-extractor" ]]; then
  mkdir -p "$install_dir/zotero-extractor"
  cp -R "$staging_dir/zotero-extractor/." "$install_dir/zotero-extractor/"
elif [[ -x "$install_dir/autonomics" ]] && cmp -s "$staging_dir/autonomics" "$install_dir/autonomics"; then
  printf 'Already installed autonomics %s at %s\n' "$version" "$install_dir/autonomics"
  exit 0
fi
mv -f "$staging_dir/autonomics" "$install_dir/autonomics"

printf 'Installed autonomics %s to %s\n' "$version" "$install_dir/autonomics"
if [[ ":$PATH:" != *":$install_dir:"* ]]; then
  printf 'Add %s to PATH before running autonomics.\n' "$install_dir"
fi
