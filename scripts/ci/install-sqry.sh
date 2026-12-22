#!/usr/bin/env bash
# Installs a pinned sqry release for CI, verifying its SHA-256 against the release's SHA256SUMS.txt.
# Usage: SQRY_VERSION=33.0.1 bash scripts/ci/install-sqry.sh      (optional: SQRY_DEST=dir, default ~/.local/bin)
set -euo pipefail

VERSION="${SQRY_VERSION:?set SQRY_VERSION, e.g. 33.0.1}"
DEST="${SQRY_DEST:-$HOME/.local/bin}"
BIN="$DEST/sqry"

if [[ -x "$BIN" ]] && "$BIN" --version 2>/dev/null | grep -q "$VERSION"; then
  echo "sqry $VERSION already installed at $BIN"
  exit 0
fi

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)          ASSET="sqry-linux-x86_64" ;;
  Linux-aarch64|Linux-arm64) ASSET="sqry-linux-arm64" ;;
  Darwin-arm64)          ASSET="sqry-macos-arm64" ;;
  Darwin-x86_64)         ASSET="sqry-macos-x86_64" ;;
  *) echo "Unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

BASE="https://github.com/verivus-oss/sqry/releases/download/v${VERSION}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading $ASSET v$VERSION"
curl -fsSL --retry 3 --retry-delay 2 -o "$TMP/$ASSET" "$BASE/$ASSET"
curl -fsSL --retry 3 --retry-delay 2 -o "$TMP/SHA256SUMS.txt" "$BASE/SHA256SUMS.txt"

EXPECTED="$(awk -v a="$ASSET" '{f=$2; sub(/^\*/, "", f)} f==a {print $1}' "$TMP/SHA256SUMS.txt")"
if [[ -z "$EXPECTED" ]]; then echo "No checksum listed for $ASSET" >&2; exit 1; fi
if command -v sha256sum >/dev/null; then ACTUAL="$(sha256sum "$TMP/$ASSET" | awk '{print $1}')"; else ACTUAL="$(shasum -a 256 "$TMP/$ASSET" | awk '{print $1}')"; fi
if [[ "$EXPECTED" != "$ACTUAL" ]]; then
  echo "Checksum mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)" >&2
  exit 1
fi
echo "Checksum verified."

mkdir -p "$DEST"
install -m 0755 "$TMP/$ASSET" "$BIN"
"$BIN" --version | tee /dev/stderr | grep -q "$VERSION"
echo "Installed $BIN"
