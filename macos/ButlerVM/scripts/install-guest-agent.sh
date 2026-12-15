#!/bin/bash
# Build the Rust guest agent for Linux arm64 and install it as a systemd service.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
CRATE="$REPO/rust/butler-guest"
TARGET="aarch64-unknown-linux-musl"
BINARY="$CRATE/target/$TARGET/release/butler-guest"
TOOLCHAIN_BIN="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin"
if [[ -x "$TOOLCHAIN_BIN/cargo" && -x "$TOOLCHAIN_BIN/rustc" ]]; then
  CARGO="$TOOLCHAIN_BIN/cargo"
  export RUSTC="$TOOLCHAIN_BIN/rustc"
else
  CARGO=cargo
fi
export RUSTFLAGS="-C linker=rust-lld -C link-self-contained=yes"
(cd "$CRATE" && "$CARGO" build --release --target "$TARGET")
[ -f "$BINARY" ] || { echo "missing built agent: $BINARY" >&2; exit 1; }
cat "$BINARY" | bash "$ROOT/scripts/vm-ssh.sh" 'set -e; tmp=$(mktemp -d /tmp/butler-guest-bin.XXXXXX); cat > "$tmp/butler-guest"; chmod +x "$tmp/butler-guest"; sudo -n install -m 0755 "$tmp/butler-guest" /usr/local/bin/butler-guest; rm -rf "$tmp"'
HOST_HASH=$(shasum -a 256 "$BINARY" | awk '{print $1}')
GUEST_HASH=$(bash "$ROOT/scripts/vm-ssh.sh" 'sha256sum /usr/local/bin/butler-guest' | awk 'NR == 1 {print $1}')
[ "$HOST_HASH" = "$GUEST_HASH" ] || { echo "guest agent checksum mismatch: host=$HOST_HASH guest=$GUEST_HASH" >&2; exit 1; }
cat "$ROOT/systemd/butler-guest.service" | bash "$ROOT/scripts/vm-ssh.sh" 'set -e; tmp=$(mktemp -d /tmp/butler-guest-unit.XXXXXX); cat > "$tmp/butler-guest.service"; sudo -n install -m 0644 "$tmp/butler-guest.service" /etc/systemd/system/butler-guest.service; rm -rf "$tmp"; sudo -n systemctl daemon-reload; sudo -n systemctl enable butler-guest; sudo -n systemctl restart butler-guest; systemctl is-active butler-guest; systemctl is-enabled butler-guest'
