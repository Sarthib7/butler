#!/bin/bash
# Discover the guest IP: serial log first, then arp scan.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGES="$ROOT/../vm-images"
LOG="$IMAGES/state/serial.log"
if [ -f "$LOG" ]; then
  IP=$(sed -n '/BUTLER_IP_BEGIN/,/BUTLER_IP_END/p' "$LOG" | grep -o 'inet [0-9.]*' | awk '{print $2}' | grep -v '^127\.' | tail -1 || true)
  if [ -n "${IP:-}" ] && ssh -n -i "$IMAGES/seed/id_ed25519" -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=2 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "debian@$IP" true 2>/dev/null; then
    echo "$IP"
    exit 0
  fi
fi
if [ -r /var/db/dhcpd_leases ]; then
  IP=$(awk '/name=butlervm/{found=1} found&&/ip_address=/{sub("ip_address=", "", $1); print $1; exit}' /var/db/dhcpd_leases)
  if [ -n "${IP:-}" ] && ssh -n -i "$IMAGES/seed/id_ed25519" -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=2 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "debian@$IP" true 2>/dev/null; then
    echo "$IP"
    exit 0
  fi
fi
# Fallback: probe bridge interfaces for live guests.
for ip in $(arp -a 2>/dev/null | grep -o '\([0-9]\+\.\)\{3\}[0-9]\+' | grep -v '\.1$' | grep -v '^224\.' | sort -u); do
  if ssh -n -i "$IMAGES/seed/id_ed25519" -o BatchMode=yes -o LogLevel=ERROR -o ConnectTimeout=2 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null "debian@$ip" true 2>/dev/null; then
    echo "$ip"
    exit 0
  fi
done
exit 1
