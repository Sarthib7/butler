#!/bin/bash
# Install and start the minimal X11 desktop inside the guest over ssh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
vm_ssh() {
  bash "$ROOT/scripts/vm-ssh.sh" "$@"
}
echo "installing desktop packages (first run takes minutes)"
vm_ssh sudo apt-get update -qq
vm_ssh sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  xserver-xorg-core xserver-xorg-input-libinput \
  xinit openbox xterm xdotool scrot x11-xserver-utils xfonts-base fonts-dejavu-core 2>&1 | tail -3
echo "starting X11 + openbox"
vm_ssh 'sudo sh -c "nohup xinit /usr/bin/openbox-session -- :0 vt1 </dev/null >/var/log/xinit.log 2>&1 &"'
sleep 4
vm_ssh 'DISPLAY=:0 xdotool getdisplaygeometry' && echo "X11 is live"
