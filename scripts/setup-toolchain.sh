#!/usr/bin/env bash
# Reinstall the official Rust + Stellar CLI toolchain into $HOME.
# The build VM is replaced roughly daily; contract source + tests in this
# repo are the asset, the toolchain is reproducible with this script.
# Approved by the project owner 2026-12-13 (official paths only).
set -euo pipefail

# Download-then-execute, never curl-pipe-to-shell: a truncated download must
# fail closed instead of executing a partial installer, and both
# fetches pin https end-to-end (--proto-redir stops a redirect
# downgrading to plaintext; the stellar installer curl previously
# followed redirects with no proto/TLS floor at all).
fetch_installer() { # $1=url; echoes temp file path
  local tmp
  tmp=$(mktemp) || return 1
  if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "$1" -o "$tmp"; then
    rm -f "$tmp"
    echo "refusing: installer download failed for $1; nothing executed" >&2
    return 1
  fi
  printf '%s' "$tmp"
}

# rustc alone is not enough: an apt/distro rustc has no rustup and
# no ~/.cargo/env, and the old script died unnamed sourcing it.
# Require rustup too, else run the official installer.
export PATH="$HOME/.cargo/bin:$PATH"
if ! command -v rustc >/dev/null 2>&1 || ! command -v rustup >/dev/null 2>&1; then
  installer=$(fetch_installer https://sh.rustup.rs)
  sh "$installer" -y --profile minimal --default-toolchain stable
  rm -f "$installer"
fi
# shellcheck disable=SC1091
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
rustup target add wasm32v1-none
rustc --version

if ! command -v stellar >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/stellar" ]; then
  installer=$(fetch_installer https://github.com/stellar/stellar-cli/raw/main/install.sh)
  sh "$installer" --user
  rm -f "$installer"
fi
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
stellar --version
echo "Toolchain ready. Build with: stellar contract build (in contracts/policy-vault)"
echo "NOTE: this script cannot change your current shell's PATH."
echo "Run:  source \"\$HOME/.cargo/env\"   (or open a new terminal)"
echo "before \"cargo test\" / \"stellar\", or they will be 'command not found'."
