#!/usr/bin/env bash
set -euo pipefail

repo=${SCIFLEET_REPO:-wjixiang/autonomics}
version=${SCIFLEET_VERSION:-latest}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

mode=
update=false
rollback=false
stage=false
for option in "$@"; do
  case "$option" in
    --help|-h)
      printf 'Usage: install.sh [--server | --desktop] [--update | --stage | --rollback]\n'
      printf 'Server mode installs the command-line gateway and is the default.\n'
      printf 'Desktop mode installs the app with a bundled gateway.\n'
      printf 'Set SCIFLEET_VERSION to choose a release tag. Use --update for an existing installation.\n'
      printf 'On Unix servers --stage prepares a managed activation and --rollback restores a compatible previous release.\n'
      exit 0
      ;;
    --server|--desktop)
      [[ -z "$mode" ]] || die "choose one of --server or --desktop"
      mode=${option#--}
      ;;
    --update) update=true ;;
    --rollback) rollback=true ;;
    --stage) stage=true; update=true ;;
    *) die "unknown argument: $option" ;;
  esac
done
mode=${mode:-server}

repo_pattern='[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*'
[[ "$repo" =~ ^$repo_pattern$ ]] || die "invalid SCIFLEET_REPO: $repo"

case "$version" in
  latest) ;;
  *[!A-Za-z0-9._-]* | '') die "invalid SCIFLEET_VERSION: $version" ;;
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
  if $stage; then die "staging requires server mode"; fi
  asset="scifleet-desktop-$target.tar.gz"
  if [[ "$os" == apple-darwin ]]; then
    install_dir=${SCIFLEET_INSTALL_DIR:-"$HOME/Applications"}
    launcher_name='SciFleet.app'
  else
    install_dir=${SCIFLEET_INSTALL_DIR:-"${XDG_DATA_HOME:-"$HOME/.local/share"}/scifleet/desktop"}
    launcher_name=launch
  fi
  if $update && [[ ! -e "$install_dir/$launcher_name" ]]; then
    die "no desktop installation found at $install_dir/$launcher_name"
  fi
else
  asset="scifleet-$target.tar.gz"
  install_dir=${SCIFLEET_INSTALL_DIR:-"$HOME/.local/bin"}
  if $update && [[ ! -x "$install_dir/scifleet" || ! -f "$install_dir/scifleet" ]]; then
    die "no server installation found at $install_dir/scifleet"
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
if [[ "$version" == latest ]] && ! $rollback && [[ -z "${SCIFLEET_PACKAGE_DIR:-}" ]]; then
  release_url=$("${download[@]}" --output /dev/null --write-out '%{url_effective}' \
    "https://github.com/$repo/releases/latest") || die "could not resolve the latest release"
  release_pattern="^https://github[.]com/($repo_pattern)/releases/tag/([A-Za-z0-9._-]+)$"
  [[ "$release_url" =~ $release_pattern ]] || die "unexpected release URL: $release_url"
  release_repo=${BASH_REMATCH[1]}
  version=${BASH_REMATCH[2]}
fi
[[ "$version" != . && "$version" != .. ]] || die "invalid release tag: $version"
release_base="https://github.com/$release_repo/releases/download/$version"

temporary_dir=$(mktemp -d "${TMPDIR:-/tmp}/scifleet-install.XXXXXX")
staging_dir=
entry_staging_dir=
install_lock=
cleanup() {
  rm -rf "$temporary_dir"
  if [[ -n "$staging_dir" ]]; then
    rm -rf "$staging_dir"
  fi
  if [[ -n "$entry_staging_dir" ]]; then
    rm -rf "$entry_staging_dir"
  fi
  if [[ -n "$install_lock" ]]; then
    rmdir "$install_lock"
  fi
}
trap cleanup EXIT

replace_link() {
  ln -s "$1" "$staging_dir/link"
  if [[ "$os" == apple-darwin ]]; then
    mv -fh "$staging_dir/link" "$2"
  else
    mv -fT "$staging_dir/link" "$2"
  fi
}

if [[ "$mode" == server ]]; then
  mkdir -p "$install_dir"
  install_dir=$(cd "$install_dir" && pwd -P)
  mkdir "$install_dir/.scifleet-server-lock" 2>/dev/null || die "server installation locked"
  install_lock="$install_dir/.scifleet-server-lock"
  staging_dir=$(mktemp -d "$install_dir/.scifleet-install.XXXXXX")
  [[ ! -d "$install_dir/scifleet" ]] || die "installation path is a directory"
  releases="$install_dir/.scifleet-releases"
  mkdir -p "$releases"
  current="$install_dir/.scifleet-current"
  previous="$install_dir/.scifleet-previous"
  if $rollback; then
    ! $update || die "choose update or rollback"
    [[ -L "$current" && -L "$previous" && -x "$previous/scifleet" ]] || die "no previous server"
    if ! grep -Eq '^[0-9]+$' "$current/storage-epoch" || ! cmp -s "$current/storage-epoch" "$previous/storage-epoch"; then
      die "unknown or incompatible storage epochs"
    fi
    "$previous/scifleet" --help >/dev/null
    old=$(readlink "$current")
    replace_link "$(readlink "$previous")" "$current"
    replace_link "$old" "$previous"
    echo "Restored previous server files. Restart after draining work."
    exit 0
  fi
elif $rollback; then
  die "rollback applies to server installations"
fi

if [[ -n "${SCIFLEET_PACKAGE_DIR:-}" ]]; then
  [[ "$version" != latest ]] || die "local packages require SCIFLEET_VERSION"
  cp "$SCIFLEET_PACKAGE_DIR/SHA256SUMS" "$SCIFLEET_PACKAGE_DIR/$asset" "$temporary_dir/"
else
  "${download[@]}" "$release_base/SHA256SUMS" -o "$temporary_dir/SHA256SUMS"
  "${download[@]}" "$release_base/$asset" -o "$temporary_dir/$asset"
fi

expected_checksum=$(awk -v file="$asset" '{gsub(/^\*/, "", $2)} $2 == file {print $1}' "$temporary_dir/SHA256SUMS")
actual_checksum=$("${checksum_command[@]}" "$temporary_dir/$asset" | awk '{print $1}')

[[ "$expected_checksum" =~ ^[[:xdigit:]]{64}$ ]] || die "checksum entry not found for $asset"
[[ "$actual_checksum" == "$expected_checksum" ]] || die "checksum mismatch for $asset"

install_desktop() {
  mkdir -p "$install_dir"
  install_dir=$(cd "$install_dir" && pwd -P)
  local lock_path="$install_dir/.scifleet-desktop-lock"
  mkdir "$lock_path" 2>/dev/null || die "another desktop installation is using $install_dir"
  install_lock=$lock_path
  local launcher="$install_dir/$launcher_name"
  if [[ -e "$launcher" && ! -L "$launcher" ]]; then
    die "desktop launcher already exists at $launcher"
  fi

  local releases="$install_dir/.scifleet-desktop-releases"
  local release_dir="$releases/$version-$actual_checksum"
  if [[ "$os" == apple-darwin ]]; then
    release_dir+=.app
  fi
  mkdir -p "$releases"
  staging_dir=$(mktemp -d "$install_dir/.scifleet-install.XXXXXX")
  if [[ ! -d "$release_dir" ]]; then
    mkdir "$staging_dir/bundle"
    tar -xzf "$temporary_dir/$asset" -C "$staging_dir/bundle"
    shopt -s nullglob
    local candidates
    if [[ "$os" == apple-darwin ]]; then
      candidates=("$staging_dir"/bundle/*-darwin-arm64/*.app)
      [[ ${#candidates[@]} == 1 && -x "${candidates[0]}/Contents/Resources/scifleet" ]] ||
        die "archive does not contain an app with a bundled gateway"
      mv "${candidates[0]}" "$release_dir"
    else
      candidates=("$staging_dir"/bundle/*-linux-x64)
      [[ ${#candidates[@]} == 1 && -x "${candidates[0]}/resources/scifleet" ]] ||
        die "archive does not contain a desktop bundle with a gateway"
      local name=${candidates[0]##*/}
      local executable=${name%-linux-x64}
      [[ -x "${candidates[0]}/$executable" ]] || die "archive does not contain the desktop executable"
      ln -s "$executable" "${candidates[0]}/.scifleet-launch"
      mv "${candidates[0]}" "$release_dir"
    fi
  fi

  if [[ "$os" == apple-darwin ]]; then
    ln -s "$release_dir" "$staging_dir/launcher"
    mv -fh "$staging_dir/launcher" "$launcher"
  else
    local applications="${XDG_DATA_HOME:-"$HOME/.local/share"}/applications"
    mkdir -p "$applications"
    entry_staging_dir=$(mktemp -d "$applications/.scifleet-entry.XXXXXX")
    local command_path=$launcher
    command_path=${command_path//\\/\\\\}
    command_path=${command_path//\"/\\\"}
    command_path=${command_path//\$/\\\$}
    command_path=${command_path//\`/\\\`}
    command_path=${command_path//%/%%}
    command_path=${command_path//\\/\\\\}
    printf '[Desktop Entry]\nType=Application\nName=SciFleet\nExec="%s"\nTerminal=false\nCategories=Science;\n' \
      "$command_path" > "$entry_staging_dir/scifleet.desktop"
    ln -s "$release_dir/.scifleet-launch" "$staging_dir/launcher"
    mv -fT "$staging_dir/launcher" "$launcher"
    mv -fT "$entry_staging_dir/scifleet.desktop" "$applications/scifleet.desktop"
  fi
  printf 'Installed SciFleet desktop %s at %s\n' "$version" "$launcher"
}

if [[ "$mode" == desktop ]]; then
  install_desktop
  exit 0
fi

candidate="$staging_dir/release"
mkdir "$candidate"
tar -xzf "$temporary_dir/$asset" -C "$candidate"
[[ -f "$candidate/scifleet" ]] || die "archive does not contain scifleet"
chmod 755 "$candidate/scifleet"
"$candidate/scifleet" --help >/dev/null || die "cannot execute server"
if [[ -f "$candidate/scifleet-embed-worker" ]]; then
  [[ -d "$candidate/embedding-licenses" ]] || die "missing embedding licenses"
fi
if [[ -e "$candidate/storage-epoch" ]]; then
  [[ -x "$candidate/scifleet-embed-worker" && -x "$candidate/scifleet-embed-worker-gpu" ]] ||
    die "incomplete worker set"
fi
# Keep installed releases immutable, including when repairing a corrupted copy.
release_dir="$releases/$version-$actual_checksum"
if [[ -d "$release_dir" ]] && ! diff -qr "$candidate" "$release_dir" >/dev/null; then
  release_dir=$(mktemp -d "$releases/$version-repair.XXXXXX")
  rmdir "$release_dir"
fi
if [[ ! -d "$release_dir" ]]; then mv "$candidate" "$release_dir"; fi
if $stage; then
  [[ -L "$current" && -x "$current/scifleet" ]] || die "staging requires a versioned installation"
  replace_link "$release_dir" "$install_dir/.scifleet-candidate"
  echo "Staged $version. The running server and current link are unchanged."
  exit 0
fi
if [[ -L "$current" && "$(readlink "$current")" != "$release_dir" ]]; then
  replace_link "$(readlink "$current")" "$previous"
fi
# Existing flat installations may have a real license directory. Leave it
# intact. The executable resolves its workers and licenses in its own release.
if [[ ! -L "$current" ]]; then replace_link "$release_dir" "$current"; fi
for name in scifleet-embed-worker scifleet-embed-worker-gpu embedding-licenses zotero-extractor scifleet; do
  if [[ -e "$release_dir/$name" && ( ! -d "$install_dir/$name" || -L "$install_dir/$name" ) ]]; then
    replace_link ".scifleet-current/$name" "$install_dir/$name"
  fi
done
replace_link "$release_dir" "$current"

printf 'Installed scifleet %s to %s\n' "$version" "$install_dir/scifleet"
if [[ ":$PATH:" != *":$install_dir:"* ]]; then
  printf 'Add %s to PATH before running scifleet.\n' "$install_dir"
fi
