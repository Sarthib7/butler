#!/bin/bash
# Build the cloud-init NoCloud seed ISO: ssh key, user, network echo for IP discovery.
set -euo pipefail
IMAGES="$(cd "$(dirname "$0")/.." && pwd)/../vm-images"
SEED_DIR="$IMAGES/seed"
STAGE="$SEED_DIR/stage"
mkdir -p "$SEED_DIR" "$STAGE"

if [ ! -f "$SEED_DIR/id_ed25519" ]; then
  ssh-keygen -t ed25519 -f "$SEED_DIR/id_ed25519" -N "" -q
fi
PUBKEY=$(cat "$SEED_DIR/id_ed25519.pub")

cat > "$SEED_DIR/meta-data" <<'META'
instance-id: butler-vm-001
local-hostname: butlervm
META

cat > "$SEED_DIR/user-data" <<USEREOF
#cloud-config
hostname: butlervm
users:
  - name: debian
    groups: sudo
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - $PUBKEY
ssh_pwauth: false
runcmd:
  - sh -c '(echo BUTLER_IP_BEGIN; ip -4 addr show scope global; echo BUTLER_IP_END) 2>/dev/null | tee /dev/console /dev/hvc0 >/dev/null || true'
USEREOF

cp "$SEED_DIR/user-data" "$SEED_DIR/meta-data" "$STAGE/"
rm -f "$IMAGES/seed.iso"
hdiutil makehybrid -iso -joliet -default-volume-name cidata -o "$IMAGES/seed.iso" "$STAGE" >/dev/null
echo "seed iso ready: $IMAGES/seed.iso"
