#!/usr/bin/env bash
set -euo pipefail

repo=${AUTONOMICS_REPO:-wjixiang/autonomics}
version=${AUTONOMICS_VERSION:-latest}
install_dir=${AUTONOMICS_INSTALL_DIR:-"$HOME/.local/bin"}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

case "${1:-}" in
  --help|-h)
    printf 'Usage: install.sh [--update]\n'
    printf 'Installs the latest GitHub release, or the tag set in AUTONOMICS_VERSION.\n'
    printf 'Use --update to require an existing installation at AUTONOMICS_INSTALL_DIR.\n'
    exit 0
    ;;
  --update)
    [[ -x "$install_dir/autonomics" && -f "$install_dir/autonomics" ]] ||
      die "no installation found at $install_dir/autonomics"
    ;;
  '') ;;
  *) die "unknown argument: $1" ;;
esac
[[ $# -le 1 ]] || die "expected at most one argument"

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
asset="autonomics-$target.tar.gz"

case "$target" in
  x86_64-unknown-linux-gnu | aarch64-apple-darwin) ;;
  *) die "no prebuilt binary for $target; see the README for a source build" ;;
esac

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
cleanup() {
  rm -rf "$temporary_dir"
  if [[ -n "$staging_dir" ]]; then
    rm -rf "$staging_dir"
  fi
}
trap cleanup EXIT

"${download[@]}" "$release_base/SHA256SUMS" -o "$temporary_dir/SHA256SUMS"
"${download[@]}" "$release_base/$asset" -o "$temporary_dir/$asset"

expected_checksum=$(awk -v file="$asset" '{gsub(/^\*/, "", $2)} $2 == file {print $1}' "$temporary_dir/SHA256SUMS")
actual_checksum=$("${checksum_command[@]}" "$temporary_dir/$asset" | awk '{print $1}')

[[ "$expected_checksum" =~ ^[[:xdigit:]]{64}$ ]] || die "checksum entry not found for $asset"
[[ "$actual_checksum" == "$expected_checksum" ]] || die "checksum mismatch for $asset"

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
