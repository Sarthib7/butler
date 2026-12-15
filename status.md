# Status

Last updated: 2026-12-15
Updated by: coordinator
Current phase: VM control PR review
Current sprint: agent computer shell

## Completed

- [x] VM scaffold commit, owner: implementer, evidence: commit `5cd3a12` on `vm-slice-1`, PR #2 open.
- [x] Main browser-enabled test run, owner: reviewer, evidence: `53 pass, 0 fail, 0 skipped`.
- [x] Events branch browser-enabled test run, owner: reviewer, evidence: `54 pass, 0 fail, 0 skipped` in `/tmp/butler-events-stream` before SSE hardening edits.
- [x] Debian image pipeline, owner: implementer, evidence: `debian-13-generic-arm64.tar.xz: OK`.
- [x] Headless boot proof, owner: implementer, evidence: serial log contained `inet 192.168.64.3/24` and `butlervm login:`.
- [x] SSH proof, owner: implementer, evidence: guest returned `butlervm` and Linux `6.12.121+deb13-arm64`.
- [x] SSE lifecycle hardening, owner: implementer, evidence: commit `c99c2ba` pushed to `events-stream`, `59 pass, 0 fail, 0 skipped`.
- [x] Docs PR, owner: coordinator, evidence: PR #3 open at `https://github.com/Sarthib7/butler/pull/3`.
- [x] Windowed desktop proof, owner: implementer, evidence: guest X11 returned `1280 800`, active window `debian@butlervm: ~`, and user reported seeing the Linux VM window.
- [x] Guest input proof, owner: implementer, evidence: typed text landed in the guest and file readback was `butler-input-ok`.
- [x] Guest screenshot proof, owner: implementer, evidence: `/tmp/vm-control-proof.png` is `PNG image data, 1280 x 800`.
- [x] VM reboot stability fixes, owner: implementer, evidence: commit `eff70c5` on `vm-slice-1`.
- [x] Kernel-gated VM tools, owner: implementer, evidence: commit `4db7b0a` on `vm-tools-1`, PR #4 open, `65 pass, 0 fail, 0 skipped`.
- [x] Live VM tool proof, owner: implementer, evidence: `vm.exec` printed `final2-exec-proof`, `vm.type` produced guest file content `final2-type-proof`, `vm.click` changed active window `6291468 -> 8388620`, and `vm.screenshot` wrote a valid 1280x800 PNG.

## In Progress

- [ ] PR review and merge sequencing, owner: maintainer, next action: review PR #1, PR #2, PR #3, and PR #4 in dependency order. File scope: GitHub pull requests.

## Blocked

None.

## Next priorities

- [ ] Add `vm.key`, owner: implementer, exit criteria: Enter can be sent without using `vm.exec` and tests cover validation plus script generation.
- [ ] Add guest desktop autostart, owner: implementer, exit criteria: reboot the VM and observe X11 without manual setup.
- [ ] Define VM network policy, owner: architect, exit criteria: decision record states allowed egress and the enforcement mechanism.

## Daily log

### 2026-12-15

- Owner: coordinator
- Completed: VM desktop control proof finished. VM reboot fixes pushed. Kernel-gated VM tools pushed in PR #4. Live Butler REST proof passed for all four VM tools.
- In Progress: PR review and merge sequencing.
- Blocked: None.
- Next: review the open PR stack.

## Key metrics

- Main test suite: 53 pass, 0 fail, 0 skipped, measured with `BUTLER_BROWSER_TEST=1 npm test` on 2026-12-15. Blind spot: proves only the tested control-plane behavior.
- Events branch test suite: 59 pass, 0 fail, 0 skipped, measured with `BUTLER_BROWSER_TEST=1 npm test` in `/tmp/butler-events-stream` on 2026-12-15. Blind spot: proves only the tested control-plane behavior.
- VM tools branch test suite: 65 pass, 0 fail, 0 skipped, measured with `BUTLER_BROWSER_TEST=1 npm test` in `/tmp/butler-vm-tools` on 2026-12-15. Blind spot: proves only the tested control-plane behavior.
- Guest root filesystem: 7.7 GB total, 6.6 GB free, measured by `df -h /` inside the guest during the first proof. Blind spot: local image size came from an interrupted resize attempt and is not part of the repeatable script path.

## Risks

- Guest desktop autostart is not proven, owner: implementer, impact: reboots can require manual setup, mitigation: add and test an autostart path, status: Open.
- VM network egress is unrestricted, owner: architect, impact: guest actions can reach the network, mitigation: define egress policy before using the VM as an isolation boundary, status: Open.
- VM artifacts contain generated keys and state, owner: release, impact: local secret leakage if committed, mitigation: keep ignore rules and inspect staged files, status: In Progress.
- SSE disconnect handling may crash the local server if not hardened, owner: implementer, impact: control-plane availability, mitigation: regression test with a real socket disconnect, status: Done in commit `c99c2ba`.

## Checklist

Checklist complete: contracts are current, decisions are logged, blockers have owners, verification is recorded, and the handoff is written.
