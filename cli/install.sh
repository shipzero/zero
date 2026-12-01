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

# Download into a private directory next to the target, not to a fixed name in the shared /tmp where another
# local user could swap the file before it is installed.
mkdir -p "$INSTALL_DIR"
STAGING_DIR=$(mktemp -d "${INSTALL_DIR}/.install-XXXXXX")
trap 'rm -rf "$STAGING_DIR"' EXIT

curl -fsSL --proto '=https' --tlsv1.2 "$DOWNLOAD_URL" -o "$STAGING_DIR/zero" || err "Download failed. Does the release exist?"
chmod +x "$STAGING_DIR/zero"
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
