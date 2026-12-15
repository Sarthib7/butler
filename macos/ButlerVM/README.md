# ButlerVM slice 1

ButlerVM is the first macOS shell slice for a dedicated agent computer. It boots a Debian arm64 Linux guest with Apple Virtualization.framework. The app window shows the guest display and a small agent-activity glow.

This is a proof slice, not a finished product. The target proof is: boot, agent transport, display, input, screenshot, then Butler control-plane integration.

## Requirements

- macOS 14 or newer on Apple silicon.
- Xcode or a Swift toolchain with Virtualization.framework.
- macOS built-ins only: `curl`, `tar`, `hdiutil`, `codesign`, `ssh-keygen`, and `ssh`.
- Rust and rustup for the guest agent. The build uses the `aarch64-unknown-linux-musl` target and produces a static Linux binary.

## Pipeline

Run commands from `macos/ButlerVM`:

```bash
bash scripts/prepare-image.sh
bash scripts/make-seed.sh
bash scripts/boot.sh
```

`prepare-image.sh` downloads the Debian 13 `generic` arm64 tarball, verifies its SHA-512 checksum, extracts `disk.raw`, and renames it to `debian-13-generic-arm64.raw`.

The `generic` image is used instead of `genericcloud` because it installs the full `linux-image-arm64` package. The slice needs virtio graphics and USB input devices, not only cloud networking and storage devices.

`make-seed.sh` creates a cloud-init NoCloud seed ISO. It generates an ephemeral SSH key pair under `macos/vm-images/seed/` when one does not exist.

`boot.sh` builds the Swift executable, ad-hoc signs it with the virtualization entitlement, and starts the VM.

After the guest finishes cloud-init, probe SSH in a second terminal:

```bash
bash scripts/discover-ip.sh
bash scripts/vm-ssh.sh hostname
```

Optional desktop proof:

```bash
bash scripts/setup-desktop.sh
```

For a headless boot during development:

```bash
.build/debug/ButlerVM \
  --disk ../vm-images/debian-13-generic-arm64.raw \
  --seed ../vm-images/seed.iso \
  --state ../vm-images/state \
  --no-window
```

Install the Rust guest agent:

```bash
bash scripts/install-guest-agent.sh
```

The script cross-compiles `rust/butler-guest` as a static aarch64 Linux binary, copies it into the guest, installs a systemd service, and starts it. The service listens on virtio-vsock port 5000.

For a transport proof, boot with `--vsock-ping`. The host connects to guest port 5000, writes `ping`, and logs the expected `pong` response:

```bash
.build/debug/ButlerVM \
  --disk ../vm-images/debian-13-generic-arm64.raw \
  --seed ../vm-images/seed.iso \
  --state ../vm-images/state \
  --no-window \
  --vsock-ping
```

## Artifact policy

Do not commit anything under these paths:

- `macos/vm-images/`
- `macos/ButlerVM/.build/`
- `rust/**/target/`

These paths can contain the Debian tarball, raw VM disk, cloud-init seed ISO, generated SSH private key, EFI variables, serial logs, Swift build output, and Rust build output.

## Security notes

- Ad-hoc signing is for local development only.
- The guest uses NAT networking. It can reach the host network and the internet unless a later network policy blocks it.
- The seed SSH key is local and ephemeral. Never commit it.
- The serial log can contain boot and cloud-init output. Treat it as local diagnostic data.
- Future `vm.*` tools must pass through the Butler kernel like every other computer-use action.

## Known limits

- The guest agent currently proves only the vsock transport. SSH remains the command channel until the agent protocol grows exec, input, and frame operations.
- Linux desktop control will need a hybrid of accessibility data and coordinate-based control.
- Network egress policy is not implemented at the VM boundary yet.
- Android support is a later backend, not part of this slice.
