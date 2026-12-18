# Compliance

How the compliance surface is implemented.

**Computed live from current fleet state, not stored.** There is no `compliance_findings` table. Every request to the endpoints below re-runs the registered checks against the database at request time.

## The three-layer model

1. **Events** — facts Cloudable emits (`packages/events`, catalogued in `docs/events.md`). Not interpretations, never customer-configurable. Public, versioned, additive-only.
2. **Checks** (`ComplianceCheck`, `apps/control-plane/src/domain/compliance/types.ts`) — procedures run over events *or* current state, evaluated continuously. Registered in `apps/control-plane/src/compliance/registry.ts`.
3. **Controls** (`apps/control-plane/src/compliance/control-map.ts`) — judgements about what a check evidences. Cloudable ships one default mapping; per-control customer override is future work.

One check can evidence several controls; one control usually needs several checks. Many-to-many, expressed as `ComplianceCheck.controlRefs: string[]` — an array of control ids, not a single tag.

## The v1 checks

| # | Check id (`registry.ts`) | Fails when | Event query? |
|---|---|---|---|
| 1 | `access-revoked-on-offboarding` | A certificate is still valid 24h after the owner was offboarded | yes |
| 2 | `active-owner` | Owner absent from the IdP or deactivated | yes |
| 3 | `no-undeclared-software` | Installed packages that nothing allows, that did not ship with the image (on a Mac: that are not Apple's own apps), and that were installed on purpose rather than as a dependency (see `docs/inheritance.md`) | yes |
| 4 | `elevated-access-approved` | A break-glass or admin session has no approval record and reason | yes |
| 5 | `retention-honoured` | A snapshot outlives its retention window without a legal hold | yes |
| 6 | `devices-reporting` | `lastVerifiedAt` older than the expected reconcile window | **no** |
| 7 | `vulnerabilities-remediated` | A fixable Critical or High vulnerability is open past its window, or scans are not keeping up | **no** |
| 8 | `no-unapproved-apt-sources` | A device has an apt source that is neither Ubuntu's own nor one of the org's approved repositories (see `docs/inheritance.md`, "Approved apt repositories") | **no** |
| 9 | `disk-encrypted` | A device's disk is not encrypted, or nothing can say | **no** |
| 10 | `firewall-enabled` | A device has no firewall blocking inbound traffic, or nothing can say | **no** |
| 11 | `os-patched` | Security updates have been pending on a device for more than 14 days | **no** |
| 12 | `auto-updates-enabled` | A device does not install security updates by itself | **no** |
| 13 | `sip-gatekeeper-enabled` | A Mac has SIP or Gatekeeper off. Only applies when the org has a Mac | **no** |
| 14 | `screen-lock-enabled` | A Mac has no screen lock. Only applies once a Mac reports it | **no** |
| 15 | `no-duplicate-app-copies` | A Mac has an app at two or more paths. Only applies once a Mac reports app copies | **no** |

Checks 1–5 belong to other feature units and are registered into `COMPLIANCE_CHECKS` as they land — this file, `control-map.ts`, and every endpoint below iterate that array generically, so they work correctly with however many of them are actually registered (including zero).

**Macs.** A Mac (a physical device) is in scope for checks 2, 3, 6, 7 and 9–15. Check 3 judges its
apps and Homebrew packages against the manifest entries that apply to a Mac (`mac:`, `brew:`);
see `docs/inheritance.md`, "Macs". It applies to a Mac once the Mac has reported its software, so
an org whose only Macs run an agent from before inventory reads `not_applicable`. Check 7 judges
a Mac's Homebrew formulae, scanned with `brew vulns`, with the same windows and scan rules as a
cloud device; apps and casks are not scanned, and macOS itself is check 11's (see
`docs/vulnerability-scanning.md`, "Macs"). Check 8 reads apt sources, which only a Linux cloud
device has. It leaves Macs out, in `appliesTo` and in `evaluate`, so an org whose only devices are
Macs reads `not_applicable` for it, never a vacuous `pass`. See `docs/agents.md`, "macOS".

**This is a starting set, not a ceiling.** A control with no registered check displays as `manual_action_required` or `not_covered` (see below) rather than silently omitting the control.

### Check #6 — "Devices are reporting" (this unit)

`apps/control-plane/src/compliance/checks/devices-reporting.ts`.

Deliberately **not** an event query. Every other check can reasonably ask "what happened, within the retention window?" over the event log (events older than the org's event retention window are deleted; see `docs/lifecycle.md`, "Event retention"). This one can't: a device that has *stopped* emitting anything is exactly the failure mode an events-only query would miss — the last event it ever produced would look identical whether it stopped one minute ago or one year ago. So `evaluate` reads `devices` directly:

```
state NOT IN ('archived_restorable', 'archived_expired', 'stopped')
AND (
  lastVerifiedAt < now() - 5 minutes
  OR (lastVerifiedAt IS NULL AND createdAt < now() - 5 minutes)
)
```

A stopped device is left out. Its owner or an admin switched it off on purpose, and that is
recorded as `device.stopped`, so its silence is expected. Once started, its agent checks in within
a poll or two. See "Stopping and starting a device" in `docs/lifecycle.md`.

The `createdAt` branch matters: a device defaults to `state = 'provisioning'`, `lastVerifiedAt = NULL` until the control agent's first successful poll. Without it, every device would fail this check for the first few minutes of its life, before the agent has had any chance to report. A device still stuck in `provisioning` past the threshold, with no report ever recorded, is correctly flagged — that's a real signal, not a startup artifact.

**A Mac gets 7 days.** A closed laptop does not poll, and people close laptops for nights,
weekends and holidays. Five minutes would flag every Mac every evening. So a physical device is
flagged only after 7 days without a check-in: `PHYSICAL_REPORTING_STALENESS_THRESHOLD_DAYS = 7`,
in `devices-reporting.ts`. A week covers a weekend plus a few days off, and still flags a Mac
that is gone before an auditor would ask. Its finding carries `thresholdMinutes: 10080`.

**A lost Mac is left out**, like an archived device. It was reported lost on purpose, recorded as
`device.reported_lost`, and its credentials are revoked, so it cannot report.

**Threshold**: `REPORTING_STALENESS_THRESHOLD_MINUTES = 5`, a named constant in `devices-reporting.ts`. The control agent polls roughly every 30s with exponential backoff up to a ~10 minute cap on failure. Five minutes is ~10x the happy-path poll interval — comfortably past a single missed poll or a short burst of jittered backoff, but well inside the ~10 minute cap, so a device that has genuinely gone dark is flagged before an auditor would notice on their own, rather than only after the cap is reached.

`appliesTo` always returns `true` — any org with a live device expects it to check in, and an org with no live devices simply produces zero findings.

Each finding: `{ checkId: "devices-reporting", deviceId, detail: { lastVerifiedAt, thresholdMinutes } }`.

### Check #7 — "Vulnerabilities are fixed on time"

`apps/control-plane/src/compliance/checks/vulnerabilities-remediated.ts`. Not an event query: it
reads the scan findings and scan records the control plane keeps (see
`docs/vulnerability-scanning.md`). One finding per device, `detailKey` the device id, with every
reason that applies in `detail.reasons`.

It does not apply (`not_applicable`) while the org has vulnerability scanning switched off.

A device fails when:

- `fix_overdue`: a **Critical** with a fix available has been open longer than the org's Critical
  window (7 days by default), or a **High** longer than its window (30 days by default). The
  clock starts when a fix first exists, not when the vulnerability was first seen. Vulnerabilities
  with no fix (including every Nix finding: vulnix reports none), and Medium and Low ones, are
  shown in the console and the export but never fail the
  check. Applies to every device that is not archived, running or not.
  Findings in a kernel that is installed but not running do not count either (below).
- `scan_overdue`: the last completed scan is older than the longest gap between the org's scan days
  plus 24 hours (8 days for a weekly schedule). Running devices only.
- `never_scanned`: no completed scan, and more than 24 hours since the later of the device's
  creation and the moment scanning was switched on. Running devices only.
- `database_stale`: the last scan used a vulnerability database built more than 7 days before the
  scan ran. Running devices only.

A stopped device cannot be scanned, so it is not failed for the last three. It scans after its next
boot. `devices-reporting` is the check that notices a device that has gone quiet.

**A Mac** is judged by the same rules and windows, on its Homebrew formulae (`brew vulns`). Only a
fix in a released version counts as a fix: most OSV fixes for formulae name an upstream commit,
which is shown as "no fix yet". A Mac's scan has no local database, so `database_stale` never
applies to it. Two Macs are not failed for the last three, only for `fix_overdue`: one reported
lost (it cannot report, like a stopped device), and one whose latest scan found no Homebrew
(`homebrew_missing`): nothing on it is in this scan's scope. A Mac whose Homebrew is older than 7.0
is failed like any device whose scans are not happening. See `docs/vulnerability-scanning.md`,
"Macs".

**A kernel that is not running.** Ubuntu keeps the previous kernel's packages after a newer kernel is
installed, as a boot fallback, and removes them when the next one is installed. Their findings would
fail `fix_overdue` until then, whatever the admin did. So a finding in a `linux-*` package whose name
holds a kernel ABI version other than the running kernel's (`linux-modules-7.0.0-1017-azure` on a
device running `7.0.0-1020-azure`) does not count towards `fix_overdue`. The vulnerable code is on
disk but not running. It stays open, in the console, the CLI and the exports, marked as in a kernel
that is not running. The running kernel is the one the device's posture reports now
(`kernelRelease`), so if someone boots into that kernel, its findings count again. A device whose
agent does not report its kernel has nothing left out. Packages with no ABI in their name
(`linux-libc-dev`, `linux-tools-common`, `linux-azure`) always count. See
`docs/vulnerability-scanning.md`, "Kernels that are not running".

Severity is `high`. Severity is per check here, not per finding, and an unremediated Critical or High
is the most serious thing this product reports.

A passing check says the process is working. It does not say there are no vulnerabilities: the
scanner only knows vulnerabilities that are in its database, in operating system packages.

Each finding: `{ checkId: "vulnerabilities-remediated", deviceId, detail: { reasons, lastScanAt,
dbBuiltAt, remediationDays, overdueFixes, overdue, runningKernel, notRunningKernel } }`, where
`overdue` names up to 10 of the most overdue CVE ids. The full list is in the vulnerabilities export.
`runningKernel` is the kernel the device reports, or null. `notRunningKernel` is `{ open,
overdueFixes }`: the open findings in a kernel that is not running, and how many of them would be
overdue. Neither is in `overdueFixes`.

### Checks #9–15 — posture

`apps/control-plane/src/compliance/checks/posture.ts`. Not event queries: each reads the posture
the device's agent last reported (`devices.posture`, see `docs/agents.md`, "Posture"), plus what
Azure guarantees. One finding per device, `detailKey` the device id, reasons in
`detail.reasons` beside the facts.

| Check | Severity | Controls | Fails with |
| :--- | :--- | :--- | :--- |
| `disk-encrypted` | high | `cryptography`, `asset-management` | `not_encrypted` |
| `firewall-enabled` | medium | `network-security` | `firewall_off` |
| `os-patched` | medium | `vulnerability-management` | `security_updates_overdue` |
| `auto-updates-enabled` | low | `vulnerability-management` | `auto_updates_off` |
| `sip-gatekeeper-enabled` | medium | `asset-management` | `sip_off`, `gatekeeper_off` |
| `screen-lock-enabled` | medium | `access-management` | `screen_lock_off` |
| `no-duplicate-app-copies` | low | `asset-management` | `duplicate_app_copies` |

**Azure devices.** Disk encryption and firewall pass from the platform even when the agent
cannot show them: managed disks are always encrypted at rest, and the devices subnet's network
security group denies all inbound. The finding detail says `source: azure_platform`. Docker and
fake devices get no such help.

**OS patched.** The clock is `devices.security_updates_pending_since`: the first report that
showed a pending security update, kept while any remain, cleared when none do. The window is
`SECURITY_UPDATE_WINDOW_DAYS = 14`, a constant. A device that has pending updates the whole time,
even different ones, keeps the clock running. That errs towards failing. The count is as fresh as
the device's own package lists; see `docs/agents.md`, "Posture".

**When the fact is missing.** The same rule for all seven:

- A fact that fails fails on every device that is not archived, running or stopped. A stopped
  device still has the disk it had.
- A fact nobody can read fails only on a **running** device. `not_reported` when its agent has
  never sent a posture (an older agent), `unknown` when it sent one without this fact (a Docker
  device has no disk encryption reading). A new device gets 24 hours before `not_reported`
  (`POSTURE_GRACE_HOURS`), like `never_scanned`.
- A stopped device that cannot report is left alone. `devices-reporting` already notices a device
  that went quiet.

So a fleet whose agents predate posture fails `auto-updates-enabled` and `os-patched` with
`not_reported` until the agents update. That is honest: there is no evidence yet.

**Applicability.** The first four apply when the org has a device that is not archived.
`sip-gatekeeper-enabled` applies only to devices whose posture says `darwin`, so an org without a
Mac reads `not_applicable`. `screen-lock-enabled` applies only to Macs whose agent reports screen
lock at all (decision D10). Until one does, it is `not_applicable`, never a finding.
`no-duplicate-app-copies` applies only to Macs whose agent reports `appCopies`. An older agent
never does, and a Linux device has none, so until a Mac reports it the check is
`not_applicable`.

**No duplicate app copies.** A Mac fails when its posture lists an app found at two or more paths
(`appCopies`, see `docs/agents.md`, "Software inventory"). A second copy is often an old one
nothing updates: iTerm2's cask keeps `/Applications/iTerm.app` current, while
`/Applications/iTerm Rosetta.app` from 2021 still runs 3.4.15. One finding per Mac. Its detail
lists each bundle id with every copy's path and version:
`{ reasons: ["duplicate_app_copies"], appCopies: [{ bundleId, copies: [{ path, version }] }] }`.
Severity low: a copy is not a vulnerability by itself. Check #7 does not scan apps.

## Checks are applicability-gated

`GET /api/v1/compliance/findings` calls `appliesTo({ orgId })` for every registered check *before* `evaluate`. A check that doesn't apply renders as `not_applicable`, not `pass` — a dashboard that shows `pass` for a check that was never actually run is worse than one that's honest about `N/A`. `evaluate` only runs for checks where `appliesTo` returned `true`; both calls run concurrently across checks (`apps/control-plane/src/compliance/evaluate-all.ts`), since each check does its own independent DB round-trip.

Per-check status is exactly one of: `pass` (applies, zero open findings), `fail` (applies, ≥1 open finding), `not_applicable` (doesn't apply to this org right now).

## Finding age

Each open finding needs a stable "first seen" timestamp so the UI can show "open 14d" instead of "just now" on every poll — but "computed live, not stored" (above) means nothing about the finding itself persists between requests.

`apps/control-plane/src/compliance/finding-store.ts` is the durable bridge, backed by a real table (`complianceFindingState`, `packages/schema/src/tables/compliance-finding-state.ts`) — **it survives a control-plane restart.** `upsertFindingFirstSeen(key)` does a single atomic `INSERT ... ON CONFLICT DO UPDATE` keyed on `(checkId, orgId, deviceId, detailKey)`: the first time a finding is seen the row is inserted stamped `now`; on every repeat sighting only `lastSeenAt` refreshes — `firstSeenAt` is deliberately absent from the update `set`, so a finding that keeps recurring across evaluations keeps its ORIGINAL detection time, never "now". Being one atomic upsert rather than a select-then-insert means two overlapping evaluations of the same finding can't race each other into duplicate rows or a `firstSeenAt` read that isn't really the first. `deviceId: null` maps to a reserved constant (`NO_DEVICE_SENTINEL`) so the column stays real `NOT NULL` and can back a genuine unique index. `clearResolvedFindings(checkId, orgId, stillOpenDetailKeys)` deletes rows whose `detailKey` is no longer in the still-open set, so a finding that closes and later reopens is treated as newly opened rather than carrying its old age. `ageInDays(firstSeen, now)` derives the whole-day age for display.

This table is bookkeeping only, not evidence — it never substitutes for re-running a check against `events`/current state (compliance is still "computed live", above), and writes/deletes to it never touch `events` itself, which stays append-only.

## Control map

`GET /api/v1/compliance/control-map` — `apps/control-plane/src/compliance/control-map.ts`.

A small static taxonomy of controls, each mapped to a framework clause (placeholder mapping; org-level override is future work — organisation-level configuration, overridable per control):

| id | framework | in scope? |
|---|---|---|
| `access-management` | ISO 27001 A.9 | yes |
| `asset-management` | ISO 27001 A.8 | yes |
| `vulnerability-management` | ISO 27001 A.12.6 | yes |
| `cryptography` | ISO 27001 A.10 | yes |
| `network-security` | ISO 27001 A.13 | yes |
| `hr-screening` | ISO 27001 A.7 | **no** |
| `physical-security` | ISO 27001 A.11 | **no** |
| `supplier-management` | ISO 27001 A.15 | **no** |

Status, computed purely from `COMPLIANCE_CHECKS` (no DB access needed for this endpoint):

- **`implemented`** — an in-scope control with at least one registered check whose `controlRefs` includes it.
- **`manual_action_required`** — an in-scope control with zero registered checks evidencing it right now (e.g. before another unit's check merges). Cloudable claims this control matters but currently has nothing automated backing it — a human needs to attest to it manually.
- **`not_covered`** — a control that is structurally out of scope for this product and will never be computed from `COMPLIANCE_CHECKS`, however many checks get registered. Most of ISO Annex A — physical security, HR screening, supplier contracts — has no bearing on the product and must not be claimed as evidenced. `hr-screening`, `physical-security`, and `supplier-management` above are examples, not an exhaustive list of everything Cloudable doesn't cover.

## Evidence export

`GET /api/v1/compliance/findings/export` — CSV, **grouped by control, not by time**. For every in-scope control with at least one evidencing check, lists that check's current open findings. Columns: `control, control_label, framework, check, check_label, device_id, first_seen_at, open_days, severity, detail`.

`severity` is real, sourced from `ComplianceCheck.severity` (`apps/control-plane/src/domain/compliance/types.ts`) — a fixed, per-check editorial classification (which of the v1 checks tends to matter more if it fails: `access-revoked-on-offboarding`, `elevated-access-approved` and `vulnerabilities-remediated` are `high`; `active-owner`, `no-undeclared-software`, and `retention-honoured` are `medium`; `devices-reporting` is `low`; the posture checks are in their own table above). Every finding under the same check shares its check's severity — there is no finer-grained per-finding score. This is the one place severity is defined: both evidence CSVs and `GET /api/v1/compliance/findings` (as `ComplianceCheckResult.severity`) read it from here, rather than each keeping an independent classification.

Three named exports:

- `GET /api/v1/compliance/exports/findings.csv` — same underlying open-findings data as the main export, narrower columns: `control, check, device_id, severity, open_since`.
- `GET /api/v1/compliance/exports/asset-inventory.csv` — one row per device in the org: `device_id, device_name, owner, state, encryption_status, drift_status, patch_status, hardening_baseline, vulnerability_scan_status, last_scan_at, open_critical, open_high, kind, os_name, os_version, serial_number, model, disk_encryption_source, firewall, firewall_source, pending_security_updates, security_updates_pending_since, auto_updates, posture_reported_at, running_kernel, open_in_not_running_kernel`.
  - `running_kernel` is the kernel the device's posture reports (`uname -r`), empty when its agent does not say. `open_in_not_running_kernel` counts its open findings in a kernel that is installed but not running. They are also in `open_critical` and `open_high`, but the check does not count them (check #7 above). Appended.
  - The columns from `kind` on come from the device's posture (`docs/agents.md`, "Posture"), appended so the earlier columns keep their place. `firewall` and `auto_updates` are `on`, `off` or `unknown`. A `*_source` column is `agent`, `azure_platform`, or empty when nothing could tell. Serial, model and OS version fall back to `physical_devices` for a laptop. Empty means not reported.
  - `vulnerability_scan_status` is `disabled` (the org has scanning off), `current`, `overdue`, `never_scanned`, or `stopped` (the device is not running and has no current scan, so it cannot be scanned until it boots). `last_scan_at` is the finish time of the last completed scan, empty if there is none. `open_critical` and `open_high` count open findings. The same rules as the compliance check and the console; see `docs/vulnerability-scanning.md`.
  - `hardening_baseline` is the security baseline label the device's own agent last reported (`cis-ubuntu-l1-v1`), or `none`. See `docs/hardening.md` for what the label means, the exceptions, and the rest of the evidence table.
  - `encryption_status` is `"encrypted_at_rest"` for `provider: "azure"` devices (Azure managed disks are encrypted at rest by Storage Service Encryption unconditionally, never opted out of). Any other device says what its agent read: `"encrypted"` or `"not_encrypted"` (FileVault on a Mac). `"unknown"` when nothing can tell, as for Docker/Fake. `patch_status` is derived from the device's own `upgrade_attempts` history: `"up_to_date"` (latest attempt succeeded), `"upgrade_failed"` (latest attempt rolled back/aborted), or `"never_upgraded"` (no attempt on record) — this reflects OS-image patch level. Live OS patch state is in `pending_security_updates` and `security_updates_pending_since`, and the `os-patched` check.
  - `drift_status` comes from the `no-undeclared-software` check (unit 8) when it's registered in `COMPLIANCE_CHECKS`: `"drifted"` if that check has an open finding for the device, `"clean"` otherwise. Reports `"unknown"` for every device if that check isn't registered yet, rather than guessing. A Mac reads `"not_applicable"`: it reports no software inventory in Phase 1, so "clean" would claim a look that never happened.

- `GET /api/v1/compliance/exports/vulnerabilities.csv` — one row per vulnerability finding, open and resolved, for every device in the org including archived ones: `device_id, device_name, vulnerability_id, package, ecosystem, installed_version, fixed_version, severity, status, first_seen_at, open_days, fix_available_since, last_seen_at, resolved_at, kernel_not_running`. For a resolved finding `open_days` is how long it took to fix. `kernel_not_running` is `yes` on an open finding in a kernel that is installed but not running, which the check does not count, and empty otherwise. Resolved rows are kept for the org's event retention window.

All three exports guard against CSV/formula injection (`apps/control-plane/src/compliance/csv.ts`): a field starting with `=`, `+`, `-`, `@`, or a tab is prefixed with `'` before quoting, since device names and finding detail are free text that flows straight into a file auditors typically open in Excel or Sheets.

## Endpoints

All under `/api/v1/compliance/*` (`apps/control-plane/src/http/routes/compliance.ts` defines the group; `http/handlers/compliance.ts` implements it):

| Method | Path | Returns |
|---|---|---|
| GET | `/control-map` | `ControlMapResponse` (JSON) |
| GET | `/findings` | `ComplianceFindingsResponse` (JSON) |
| GET | `/findings/export` | CSV, grouped by control |
| GET | `/exports/asset-inventory.csv` | CSV |
| GET | `/exports/findings.csv` | CSV |
| GET | `/exports/vulnerabilities.csv` | CSV |

Wire types: `packages/contracts/src/domains/compliance.ts`.

Every endpoint requires a signed-in caller (a console session or a CLI token) and reads the org from that caller, never from the request (`CurrentUserAuthentication` in `http/middleware/auth.ts`). Nothing takes an `orgId`.
