#!/usr/bin/env bash
set -euo pipefail

# ── zero CLI Installer ──────────────────────────────────────────────────────
# Usage: curl -fsSL https://shipzero.sh/cli/install.sh | bash

REPO="shipzero/zero"
INSTALL_DIR="${HOME}/.zero/bin"

log() { echo -e "\033[1;34m[zero]\033[0m $1"; }
err() { echo -e "\033[1;31m[zero]\033[0m $1" >&2; exit 1; }

case "$(uname -s)" in
  Linux*)  BINARY="zero-linux" ;;
  Darwin*) BINARY="zero-macos" ;;
  *)       err "Unsupported OS: $(uname -s)" ;;
esac

LATEST=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name"' | cut -d '"' -f 4)
if [ -z "$LATEST" ]; then
  err "Could not determine latest release. Check https://github.com/${REPO}/releases"
fi

log "Installing zero ${LATEST} (${BINARY})..."

DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${LATEST}/${BINARY}"
CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${LATEST}/SHA256SUMS"

mkdir -p "$INSTALL_DIR"
STAGING_DIR=$(mktemp -d "${INSTALL_DIR}/.install-XXXXXX")
trap 'rm -rf "$STAGING_DIR"' EXIT

curl -fsSL --proto '=https' --tlsv1.2 "$DOWNLOAD_URL" -o "$STAGING_DIR/zero" || err "Download failed. Does the release exist?"
chmod +x "$STAGING_DIR/zero"

# Integrity check: the release publishes SHA256SUMS; refuse a binary that does not match.
if curl -fsSL --proto '=https' --tlsv1.2 "$CHECKSUMS_URL" -o "$STAGING_DIR/SHA256SUMS"; then
  EXPECTED=$(grep " ${BINARY}\$" "$STAGING_DIR/SHA256SUMS" | awk '{print $1}')
  if [ -z "$EXPECTED" ]; then
    err "SHA256SUMS does not contain an entry for ${BINARY}"
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL=$(sha256sum "$STAGING_DIR/zero" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$STAGING_DIR/zero" | awk '{print $1}')
  else
    err "Neither sha256sum nor shasum available — cannot verify the binary"
  fi
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    err "Checksum mismatch: expected ${EXPECTED}, got ${ACTUAL} — the downloaded binary is not trustworthy. Not installing."
  fi
  log "Checksum verified"
else
  err "Could not download SHA256SUMS — refusing to install an unverified binary (releases since the checksum introduction publish it)"
fi

mv "$STAGING_DIR/zero" "$INSTALL_DIR/zero"

log "Installed zero ${LATEST} to ${INSTALL_DIR}/zero"

# Add to PATH if not already there
if [[ ":$PATH:" != *":${INSTALL_DIR}:"* ]]; then
  SHELL_NAME=$(basename "$SHELL")
  case "$SHELL_NAME" in
    zsh)  RC_FILE="$HOME/.zshrc" ;;
    bash) RC_FILE="$HOME/.bashrc" ;;
    *)    RC_FILE="" ;;
  esac

  if [ -n "$RC_FILE" ]; then
    if ! grep -q '.zero/bin' "$RC_FILE" 2>/dev/null; then
      echo 'export PATH="$HOME/.zero/bin:$PATH"' >> "$RC_FILE"
      log "Added ~/.zero/bin to PATH in ${RC_FILE}"
    fi
  fi

  echo ""
  echo "  Run this to use zero in the current shell:"
  echo "    export PATH=\"\$HOME/.zero/bin:\$PATH\""
  echo ""
fi

echo "  Get started:"
echo "    zero login user@example.com"
echo "    zero deploy ghcr.io/shipzero/demo:latest"
echo ""
