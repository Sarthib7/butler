# Status

Last updated: 2026-12-15
Updated by: coordinator
Current phase: VM slice 1 proof and PR slicing
Current sprint: agent computer shell

## Completed

- [x] VM scaffold commit, owner: implementer, evidence: commit `5cd3a12` on `vm-slice-1`, PR #2 open.
- [x] Main browser-enabled test run, owner: reviewer, evidence: `53 pass, 0 fail, 0 skipped`.
- [x] Events branch browser-enabled test run, owner: reviewer, evidence: `54 pass, 0 fail, 0 skipped` in `/tmp/butler-events-stream` before SSE hardening edits.
- [x] Debian image pipeline, owner: implementer, evidence: `debian-13-generic-arm64.tar.xz: OK`.
- [x] Headless boot proof, owner: implementer, evidence: serial log contains `inet 192.168.64.3/24` and `butlervm login:`.
- [x] SSH proof, owner: implementer, evidence: guest returned `butlervm` and Linux `6.12.121+deb13-arm64`.

## In Progress

- [ ] VM desktop proof, owner: implementer, next action: finish `setup-desktop.sh`, then test input and screenshots. File scope: `macos/ButlerVM/scripts/`, guest VM state.
- [ ] SSE lifecycle hardening, owner: implementer, next action: inspect subagent diff and run regression tests. File scope: `src/server.ts`, `src/runtime/events.ts`, `src/runtime/approvals.ts`, `src/runtime/service.ts`, `test/server.test.ts`.
- [ ] Docs PR, owner: coordinator, next action: commit and push `docs-vm-handoff`. File scope: `README.md`, `AGENTS.md`, `docs/vm-slice-1.md`, `status.md`.

## Blocked

None.

## Next priorities

- [ ] Finish VM desktop proof, owner: implementer, exit criteria: X11 responds to `xdotool getdisplaygeometry` inside the guest.
- [ ] Prove VM input and screenshot path, owner: implementer, exit criteria: command output and image artifact verify the same guest action.
- [ ] Push SSE hardening PR update, owner: implementer, exit criteria: regression tests pass and disconnect cleanup is covered.
- [ ] Design Butler `vm.*` kernel tools, owner: architect, exit criteria: interface contract and decision record exist before implementation.

## Daily log

### 2026-12-15

- Owner: coordinator
- Completed: VM scaffold committed and PR #2 opened.
- In Progress: VM desktop proof, SSE lifecycle hardening, docs PR.
- Blocked: None.
- Next: finish desktop proof and push the docs PR.

## Key metrics

- Main test suite: 53 pass, 0 fail, 0 skipped, measured with `BUTLER_BROWSER_TEST=1 npm test` on 2026-12-15. Blind spot: proves only the tested control-plane behavior.
- Events branch test suite: 54 pass, 0 fail, 0 skipped, measured with `BUTLER_BROWSER_TEST=1 npm test` in an isolated worktree on 2026-12-15. Blind spot: run happened before the SSE hardening edits.
- Guest root filesystem: 7.7 GB total, 6.6 GB free, measured by `df -h /` inside the guest. Blind spot: local image size came from an interrupted resize attempt and is not part of the repeatable script path.

## Risks

- VM display/input proof may expose missing guest drivers or X11 configuration, owner: implementer, impact: slice 1 cannot prove desktop control, mitigation: inspect `serial.log`, X11 logs, and loaded modules, status: In Progress.
- SSE disconnect handling may crash the local server if not hardened, owner: implementer, impact: control-plane availability, mitigation: regression test with a real socket disconnect, status: In Progress.
- VM artifacts contain generated keys and state, owner: release, impact: local secret leakage if committed, mitigation: keep ignore rules and inspect staged files, status: In Progress.

## Checklist

- [x] Contracts current
- [x] Decisions logged
- [x] Blockers owned
- [x] Verification recorded
- [x] Handoff written
