#!/usr/bin/env bash
# Reinstall the official Rust + Stellar CLI toolchain into $HOME.
# The build VM is replaced roughly daily; contract source + tests in this
# repo are the asset, the toolchain is reproducible with this script.
# Approved by the project owner 2026-12-13 (official paths only).
set -euo pipefail

if ! command -v rustc >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain stable
fi
# shellcheck disable=SC1091
. "$HOME/.cargo/env"
rustup target add wasm32v1-none
rustc --version

if ! command -v stellar >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/stellar" ]; then
  curl -sSL https://github.com/stellar/stellar-cli/raw/main/install.sh \
    | sh -s -- --user
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
stellar --version
echo "Toolchain ready. Build with: stellar contract build (in contracts/policy-vault)"
echo "NOTE: this script cannot change your current shell's PATH."
echo "Run:  source \"\$HOME/.cargo/env\"   (or open a new terminal)"
echo "before \"cargo test\" / \"stellar\", or they will be 'command not found'."
