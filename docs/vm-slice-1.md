# VM slice 1 handoff

Date: 2026-12-15
Owner: coordinator

## Purpose

Butler is moving toward a dedicated agent computer. The first slice is a macOS shell app that boots a Debian arm64 Linux VM with Apple Virtualization.framework.

Butler remains the control plane. The VM shell is not integrated into Butler tools yet.

## Verified state

VERIFIED: `main` was at `c00e7b8` before the VM branch.

VERIFIED: PR #1 is open for `events-stream`: `https://github.com/Sarthib7/butler/pull/1`.

VERIFIED: PR #2 is open for `vm-slice-1`: `https://github.com/Sarthib7/butler/pull/2`.

VERIFIED: `vm-slice-1` commit `5cd3a12` adds the VM shell scaffold. Commit `5508bc9` then fixed the glow proof startup race. The branch is currently at `5508bc9`.

VERIFIED: `bash scripts/build.sh` completed and ad-hoc signed `.build/debug/ButlerVM`.

VERIFIED: all shell scripts passed `bash -n`.

VERIFIED: the Debian 13 `generic` arm64 tarball downloaded and passed SHA-512 verification:

```text
debian-13-generic-arm64.tar.xz: OK
```

VERIFIED: the first headless boot printed:

```text
ButlerVM: machine started
```

VERIFIED: `macos/vm-images/state/serial.log` contained:

```text
BUTLER_IP_BEGIN
inet 192.168.64.3/24
butlervm login:
```

VERIFIED: SSH exec worked. The probe returned:

```text
butlervm
Linux butlervm 6.12.121+deb13-arm64 #1 SMP Debian 6.12.121-1 (2026-12-06) aarch64 GNU/Linux
virtio_gpu usbhid virtio_net virtio_blk
/dev/vda1 7.7G 807M 6.6G 11% /
```

VERIFIED: `/v1/events` branch tests passed in an isolated worktree before the later SSE hardening work:

```text
tests 54
pass 54
fail 0
skipped 0
```

VERIFIED: `main` branch browser-enabled tests passed before the VM work:

```text
tests 53
pass 53
fail 0
skipped 0
```

## Decisions

VERIFIED: The image changed from `genericcloud` to `generic`. The running guest has `virtio_gpu` and `usbhid` loaded. These devices are required for the display and input path.

VERIFIED: The raw image tarball contains `disk.raw`. `prepare-image.sh` now accepts that name and renames it to `debian-13-generic-arm64.raw`.

VERIFIED: The first resize implementation used `dd` and assumed cheap sparse-file growth. That assumption was wrong on the USB HFS+ external volume. The process entered disk I/O for minutes and was stopped. The script no longer resizes the image. The local image is still 8 GiB because the stopped operation had already extended it.

VERIFIED: `setup-desktop.sh` initially failed because `/Volumes/Sarthi MAC` contains a space. The script now uses a shell function and quotes the script path correctly.

INFERRED: The reduced `genericcloud` kernel may not expose the needed display and input devices. This is no longer important for slice 1 because `generic` works in the running guest.

## Artifact rules

VERIFIED: These paths are ignored and must not enter git:

```text
macos/vm-images/
macos/ButlerVM/.build/
```

They can contain VM disks, tarballs, seed ISOs, generated SSH keys, serial logs, EFI variables, and Swift build output.

## Current unknowns

UNKNOWN: whether `setup-desktop.sh` completes the X11 package install and starts Openbox. The install was still running when this handoff was written.

UNKNOWN: whether the windowed `VZVirtualMachineView` path shows the guest correctly. The validated boot was headless.

UNKNOWN: whether input injection and screenshots work through the guest desktop. They have not been tested yet.

VERIFIED: SSE hardening commit `c99c2ba` is pushed to `events-stream`. Browser-enabled tests completed with `tests 59`, `pass 59`, `fail 0`, `skipped 0`.

VERIFIED: with the SSE source reverted and the new tests kept, the slow-client test exited nonzero. Node reached the 512 MiB heap cap in about 0.88 seconds with `FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory`.

VERIFIED: with only `src/runtime/approvals.ts` reverted, the duplicate-digest test exited nonzero at `assert.ok(rejected)`.

## Next actions

1. Finish the X11 setup proof inside the guest.
2. Restart the VM in windowed mode and confirm the display path.
3. Prove input injection and screenshot capture.
4. Integrate VM actions behind Butler kernel tools only after the proof is stable.

## Do not do yet

- Do not integrate `vm.*` tools into the public Butler registry without kernel tiers, validation, readback strings, tests, and registry entries.
- Do not treat NAT networking as a network policy. The guest can use network egress.
- Do not commit generated VM artifacts or seed keys.
- Do not use ad-hoc signing as a release signing plan.
