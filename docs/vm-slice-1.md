# VM slice 1 handoff

Date: 2026-12-15
Owner: coordinator

## Purpose

Butler is moving toward a dedicated agent computer. The first slice is a macOS shell app that boots a Debian arm64 Linux VM with Apple Virtualization.framework.

Butler remains the control plane. VM actions now pass through the same kernel as browser, file, shell, and desktop actions.

Correction: the first version of this handoff said VM tools were not integrated. That was true before the control proof finished. Commit `4db7b0a` in PR #4 now adds the first kernel-gated VM tools.

## Verified state

VERIFIED: `main` is at `c00e7b8`.

VERIFIED: these pull requests are open and mergeable:

```text
1 events-stream->main MERGEABLE https://github.com/Sarthib7/butler/pull/1
2 vm-slice-1->main MERGEABLE https://github.com/Sarthib7/butler/pull/2
3 docs-vm-handoff->main MERGEABLE https://github.com/Sarthib7/butler/pull/3
4 vm-tools-1->vm-slice-1 MERGEABLE https://github.com/Sarthib7/butler/pull/4
```

VERIFIED: `vm-slice-1` is at `eff70c5`. It contains the VM shell scaffold, the glow startup race fix, headless shutdown exit, pinned VM MAC address, bidirectional serial console, and DHCP lease IP discovery.

VERIFIED: `vm-tools-1` is at `4db7b0a`. It adds `vm.exec`, `vm.type`, `vm.click`, and `vm.screenshot` behind kernel approval.

VERIFIED: `bash scripts/build.sh` completed and ad-hoc signed `.build/debug/ButlerVM`.

VERIFIED: all shell scripts passed `bash -n`.

VERIFIED: the Debian 13 `generic` arm64 tarball passed SHA-512 verification:

```text
debian-13-generic-arm64.tar.xz: OK
```

VERIFIED: SSH exec works. A current probe returned:

```text
butlervm
6.12.121+deb13-arm64
```

VERIFIED: X11 is live inside the windowed guest. A current probe returned:

```text
1280 800
debian@butlervm: ~
```

REPORTED: the user saw the Linux VM window on macOS. This supports the human-visible host window path only by report, not by a host screenshot.

VERIFIED: guest input injection works. Typed text reached the guest shell, and the guest file contains:

```text
butler-input-ok
```

VERIFIED: guest screenshot capture works. `/tmp/vm-control-proof.png` is a PNG image with geometry `1280 x 800`.

## VM tool proof

VERIFIED: the final `vm-tools-1` test run printed:

```text
tests 65
pass 65
fail 0
skipped 0
```

The command was `BUTLER_BROWSER_TEST=1 npm test`. Blind spot: this proves only the tested behavior.

VERIFIED: reverting only the `vm.exec` T2 floor made the focused test fail with exit 1. The collected failure was `vm.exec keeps a T2 floor and escalates destructive guest shell commands`.

VERIFIED: live Butler REST calls against the windowed VM at `192.168.64.3` produced these results:

```text
vm.exec stdout: final2-exec-proof
guest /tmp/final2-type-proof: final2-type-proof
vm.click active window change: 6291468 -> 8388620
final-vm-shot2.png: PNG image data, 1280 x 800, 8-bit/color RGB, non-interlaced
final-vm-shot2.png size: 15215 bytes
```

VERIFIED: `vm.type` typed the shell command into the focused guest terminal. `vm.exec` then sent Return through `xdotool key`. The file content above is the readback proof.

## Decisions

VERIFIED: The image changed from `genericcloud` to `generic`. The running guest has `virtio_gpu` and `usbhid` loaded. These devices are required for the display and input path.

VERIFIED: The raw image tarball contains `disk.raw`. `prepare-image.sh` accepts that name and renames it to `debian-13-generic-arm64.raw`.

VERIFIED: The first resize implementation used `dd` and assumed cheap sparse-file growth. That assumption was wrong on the USB HFS+ external volume. The process entered disk I/O for minutes and was stopped. The script no longer resizes the image. The local image is still 8 GiB because the stopped operation had already extended it.

VERIFIED: `setup-desktop.sh` initially failed because `/Volumes/Sarthi MAC` contains a space. The script now quotes the script path correctly.

VERIFIED: random per-boot MAC addresses broke guest networking. The VM controller now pins the MAC address to `72:2c:94:7d:a8:d4`.

VERIFIED: first-boot serial IP blocks go stale after reboot. `discover-ip.sh` now validates serial-derived addresses through SSH, uses the macOS DHCP lease table for `name=butlervm`, and falls back to ARP probing.

VERIFIED: SSH discovery probes can consume stdin. `vm-ssh.sh` now runs discovery with stdin closed, and discovery probes use `ssh -n`. The regression test uses a fake `ssh` that reproduces stdin consumption.

INFERRED: The reduced `genericcloud` kernel may not expose the needed display and input devices. This is no longer important for slice 1 because `generic` works in the running guest.

## Artifact rules

VERIFIED: These paths are ignored and must not enter git:

```text
macos/vm-images/
macos/ButlerVM/.build/
```

They can contain VM disks, tarballs, seed ISOs, generated SSH keys, serial logs, EFI variables, and Swift build output.

## Resolved unknowns

VERIFIED: Xorg and Openbox are running in the guest. `xdotool` and `scrot` are installed at `/usr/bin/xdotool` and `/usr/bin/scrot`.

REPORTED: the user saw Linux in the host VM window. This resolves the windowed-display unknown by user report, not by host screenshot.

VERIFIED: input injection and screenshot capture work through the guest desktop.

VERIFIED: VM actions are integrated behind Butler kernel tools in PR #4.

## Current unknowns

UNKNOWN: whether the guest desktop restarts automatically after every VM reboot. The current proof started the desktop explicitly.

UNKNOWN: whether one shared VM queue is the right long-term concurrency model. It is correct for one VM display, but it serializes independent guest shell calls.

UNKNOWN: whether the VM network should remain unrestricted NAT. The guest currently has network egress.

## Next actions

1. Review and merge PR #1, PR #2, PR #3, and PR #4 in dependency order.
2. Add a small `vm.key` tool for Enter, Tab, Escape, Delete, and arrow keys.
3. Add an explicit desktop autostart path inside the guest.
4. Define the VM network policy before treating the VM as an isolation boundary.

## Do not do yet

- Do not treat NAT networking as a network policy. The guest can use network egress.
- Do not commit generated VM artifacts or seed keys.
- Do not use ad-hoc signing as a release signing plan.
