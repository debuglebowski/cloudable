# Device lifecycle

How device lifecycle is implemented. Devices are archived, never deleted. Drift is flagged.
Cloudable fixes only what a package's Ensure setting covers, and that is not part of this
lifecycle (see `docs/inheritance.md`). Nothing in this lifecycle silently "fixes" anything.

Domain code: `apps/control-plane/src/domain/archive/*`. HTTP surface:
`apps/control-plane/src/http/routes/archive.ts` (+ handlers in `http/handlers/archive.ts`),
wire types in `packages/contracts/src/domains/archive.ts`.

## The state machine

```
       live                          archived
┌──────────────────┐   archive()   ┌────────────────────┐   expiry sweep   ┌───────────────────┐
│ provisioning      │ ────────────▶│ archived_restorable │ ───────────────▶│ archived_expired   │
│ running           │               │ (retention clock    │  (not built in   │ (volume data hard- │
│ stopped           │               │  running)           │   this unit —    │  deleted; record   │
│ error             │               │                     │   see below)     │  permanent; events │
└──────────────────┘               └────────────────────┘                  │  see below)        │
                                                                             └───────────────────┘
```

**A Mac** (a physical device, `docs/agents.md`, "macOS") uses the same states. It is born in
`provisioning` when the owner or an admin adds it, and its agent's first check-in moves it to
`running`, the same `markVerified` step a cloud device takes. Nothing provisions, stops,
starts, snapshots or restores a Mac: those are cloud operations, and the cloud loops only read
devices with a `cloud_devices` row. Asking for one of them on a Mac is a 422
`not_supported_for_physical_device`, with a message that says so. A Mac leaves service by being
archived, by its owner being offboarded, or by being reported lost. See "A Mac: lost, found,
archived".

### A Mac: lost, found, archived

All three live in `domain/device/physical-lifecycle.ts`. Each is one transaction, recorded.

**Report lost.** The owner or an admin, for a Mac only (`POST /api/v1/devices/:id/report-lost`,
`cloudable devices report-lost <device>`, or the console). It:

- sets `physical_devices.lost_at`;
- revokes the Mac's device credentials and its unused enroll tokens, so its next attest is a 401
  (`device.credential_revoked`, `device.enroll_token_revoked`);
- signs the owner out everywhere: `people.credentials_revoked_at` is set, which refuses every
  CLI token and bearer issued before it, and the owner's console sessions are deleted;
- revokes the owner's live SSH certificates (`access.certificate_revoked`) and ends their open
  terminal and file sessions;
- records `device.reported_lost` with the owner and how many of each it revoked.

The owner signs in again to work. A lost Mac reads "Lost" in the console and CLI. It is left out
of the "devices are reporting" check, and any attest from it is refused as `device_lost`.
Reporting it lost twice is a 409. A cloud device cannot be reported lost: 422
`not_supported_for_cloud_device`.

**Mark found.** Same people, `POST /api/v1/devices/:id/mark-found` or
`cloudable devices mark-found <device>`. It clears `lost_at` and records `device.marked_found`. It
restores nothing: the credentials stay revoked. To use the Mac again, create a new enroll token
and run the Mac command on it. While the Mac is lost, creating an enroll token is a 409.

**Archive.** The owner archives their Mac (`POST /api/v1/archive/devices/:id/archive`), the same
rule as a cloud device. It revokes the credentials and unused tokens, sets
`archived_restorable` and `archivedAt`, and records `device.physical_archived` (not
`device.archived`, which needs a snapshot). There is no snapshot, so the response has
`snapshotId` and `retentionExpiresAt` null, and nothing ever restores it. The record stays.
The console and CLI call it "Archived". A lost Mac can be archived.

**Offboarding** the owner archives each of their Macs the same way (`trigger: "offboarding"`),
after clearing the owner: `device.owner_cleared`, `device.physical_archived`,
`device.offboarded`. A Mac is never stopped; there is nothing to stop.

There is exactly one path back: **a restore onto an archived device un-archives it**
(`domain/archive/perform-restore.ts`'s `claimDeviceForRestore` sets `provisioning` and
clears `archivedAt`). Nothing else does, and nothing unattended is allowed to —
`status-refresh` refuses with `archived_requires_restore` precisely because reviving a
device is approval-gated work, not something a background pass decides.

That transition is not optional. Every other writer keys off the archived states —
`markVerified` will not promote an archived row, status-refresh takes its
`already_archived` no-op branch, the compliance checks exclude it, offboarding skips it —
so a device rebuilt from a snapshot and left reading `archived_restorable` would run,
bill and serve sessions while governed by nothing.

`archiveDevice` remains one-way as an *operation*: archiving an already-archived device
still fails. `devices` rows are never deleted: the two archived states and `archivedAt`
are permanent. The device's events are not: they age out under event retention (below).

This paragraph used to say a restore "never flips `devices.state`", which was true only
because restore did not do anything at all.

`archiveDevice(deviceId, approvalId?)` (`domain/archive/archive.ts`) drives the `live →
archived_restorable` transition:

1. Calls `ProvisioningService.archive()` — the actual device-side archive action.
2. Sets `devices.state = "archived_restorable"`, `archivedAt = now`.
3. Calls `createSnapshot(deviceId, "archive")` for the final snapshot.
4. Emits `device.archived` with `{snapshotId, retentionExpiresAt}`.

Archiving a device directly is **not** itself on the approval-consumer list —
`approvalId` is optional and only used for actor attribution on the emitted event (see
"Actor attribution" below). Offboarding (unit 16) is the approval-gated flow that calls
this primitive after obtaining its own approval.

## SCIM offboarding

A SCIM `active=false` update or `DELETE` deactivates the person. Cloudable revokes console and
CLI credentials and SSH certificates, ends live sessions, and requests offboarding if the person
owns a device that has yet to be archived. The org's `offboarding` approval mode controls when
archiving runs. Cloud devices go through the existing stop, archive and data retention flow.
Macs are archived and their device credentials and enroll tokens are revoked.
Archived devices retain the person's ownership.

The person record remains. Setting `active=true` allows fresh sign-ins and prevents outstanding
SCIM requests from archiving their devices. Revoked credentials and archived devices keep their
recorded states.

## Sub-states

`archived_restorable` vs. `archived_expired` are real values of `devices.state`. For a
`snapshot` row (which outlives the device and has its own retention clock — see
"Archive is separate from Devices" in `docs/frontend.md`), the equivalent distinction is
**computed, not stored**: `getSnapshotSubState()` (`domain/archive/sub-state.ts`) derives
it from the row — `capturedDisks`, `expiredAt`, `dataMissingAt` — rather than from a
column of its own that could drift out of sync. See "Snapshot integrity" below for the
four values and their precedence.

An expired snapshot's restore is **greyed out with a stated reason, never hidden**:
`restoreUnavailableReason()` returns a human-readable sentence (`null` when restore is
available), and `restoreSnapshot()` fails with a typed `SnapshotExpiredError` carrying
that same reason rather than a bare not-found or a silent no-op. The HTTP layer maps this
to `409 Conflict`, distinct from `404` (the snapshot exists; it just isn't restorable).

## Retention clock

`retentionDays` is resolved per-snapshot at creation time via `resolveSetting()`
against the org → device chain (retention is org-wide; a profile cannot set it), key
`archive.retentionDays`, default **30**, org-configurable. `expiresAt =
createdAt + retentionDays`. The clock is fixed at snapshot creation — changing the org's
policy afterward does not retroactively move an existing snapshot's `expiresAt`.

The sweep **is** built: `expiry/daemon.ts` runs `expireOverdueSnapshots` on a 60s
leader-elected loop, over the candidates `computeExpirySweepCandidates(now?)` returns
(every snapshot where `expiresAt < now`, `expiredAt IS NULL`, `legalHold = false`).

It hard-deletes too. For each candidate the sweep calls
`ProvisioningService.deleteSnapshotDisk` for every id in `snapshots.capturedDisks`, and
only once all of them succeeded does it set `expiredAt` and publish `snapshot.expired`.
The event carries `deletedDiskExternalIds`, so the evidence names what was destroyed
instead of asserting that something was.

Deletion comes **first** deliberately. Check #5 ("retention is honoured",
`compliance/checks/retention-honoured.ts`) reads `expiredAt` as proof that hard-deletion
happened on schedule, so the event can only be written after the thing it attests to
actually occurred. For a long time it was not: the sweep set `expiredAt` and deleted
nothing, the console told people the volume data was gone, and the check went green over
a deletion that never happened.

A snapshot whose disks could not all be destroyed is **left overdue** — not expired, no
event — and retried on the next pass, so the check correctly stays red while data that
should be gone is still there. `deleteSnapshotDisk` is idempotent for exactly this
reason: a retry after a partial pass re-runs the disks that already succeeded.

Rows with an empty `capturedDisks` (written before snapshots captured real ids — six
exist in production) expire with `deletedDiskExternalIds: []`. Nothing is destroyed
because nothing was recorded to aim a delete at, and the event says so rather than
implying a deletion. Whether an orphaned managed-disk snapshot exists behind any of them
is not something the control plane can answer; that needs a one-off reconciliation
against the subscription, by disk name.

## Legal hold

`setLegalHold(snapshotId, reason)` / `clearLegalHold(snapshotId, reason)` toggle
`snapshots.legalHold` (+ `legalHoldReason`) and emit `snapshot.legal_hold_set` /
`snapshot.legal_hold_cleared`. Both require a non-empty `reason` — a legal hold with no
stated reason is rejected (`InvalidLegalHoldReasonError`, `400`), mirroring the "reason
required, never optional" rule for approvals even though a legal hold is not itself an
approval object.

A legal-hold snapshot is excluded from `computeExpirySweepCandidates()` regardless of how
far past `expiresAt` it is — the clock doesn't advance while a hold is on, it's simply
never evaluated. This renders as a **documented exception**, not an error: the snapshot
stays fully visible and restorable, just permanently exempt from the sweep until cleared.
Clearing a hold does **not** recompute `expiresAt` — the original retention window
resumes as if the hold had paused it, not reset it.

## Event retention

Snapshots are not the only thing with a clock. Events are deleted once they are older than
the org's **event retention window**: setting `events.retentionDays`, org scope only,
**default 365**, never below **90**. It is separate from `archive.retentionDays` above,
which is how long a snapshot's volume data lives. Constants and validation:
`domain/retention/policy.ts`. The window is edited on the org settings page (Retention
tab), with `cloudable org update --event-retention-days <n>`, or through the generic
settings endpoint; all three go through the same validation, so the floor holds on every
path. A stored value below the floor, written some other way, is raised to the floor when
the sweep reads it, so a bad row can never turn the sweep into a mass delete.

The sweep is `expireEventsPastRetention` (`domain/retention/sweep.ts`), run by the expiry
daemon (`expiry/daemon.ts`) under its leader lock once an hour. The window is measured in
months, so a faster clock would only add cost. Each run deletes at most 50,000 events per
org, oldest first, so a backlog drains over successive passes. Three rules decide what is
eligible:

- **Older than the window.** `occurred_at` before `now - retentionDays`.
- **A correlation group goes as a unit.** Everything one operation produced shares a
  `correlationId`, and the compliance checks read those events together (check #4 looks for
  the `approval.granted` that shares an elevation's correlation id). An event is held back
  while any event in its group is still inside the window, so a check never sees an
  operation cut in half at the cutoff. A caller-supplied correlation id that is reused for
  every call keeps its whole group alive; every id the control plane generates is fresh per
  operation.
- **Legal hold.** An event of a device that has a snapshot under legal hold is kept, and so
  is the rest of its group. A hold exists to preserve evidence, so the device's history
  must not age out underneath it. Org-level events (no device) are not covered by a
  device's hold on their own. Clearing the hold makes the events eligible again on the
  next run.

Each run that deletes something records it in the same transaction as `org.events_expired`
(tier 1): the cutoff, the window in force and a count, never anything from the deleted
rows. A deletion with no record would leave an auditor looking at a gap they cannot
explain; a record with no deletion would claim something that did not happen. That record
is itself an event, so it expires on the same schedule as the rest.

Vulnerability scan data follows the same window, in the same hourly run
(`domain/vulnerability-scan/retention.ts`). Resolved findings older than the window are
deleted, counted from when they were resolved. Scan records older than the window are deleted
too, except a device's latest completed scan, which decides whether the device counts as
scanned. A finding that is still open is never deleted, however old. A device with a snapshot
under legal hold keeps all of it, by the same definition of "held" the event rules use. This
writes no event of its own: these rows are bookkeeping, and the record of each scan is the
`device.vulnerability_scan_completed` event, which expires on the event rules above. See
`docs/vulnerability-scanning.md`.

What this means for the rest of the product:

- The evidence export and the compliance checks see only events still inside the window. An
  auditor's look-back is bounded by it, which is the reason it is configurable.
- Check #1 (`access-revoked-on-offboarding`) reads `device.offboarded` events. Once an
  offboarding has aged out it is no longer a subject of the check. SSH certificates are
  valid for about 8 hours, so nothing relevant outlasts the 90-day floor.
- Device records, snapshots, certificates and approvals are rows in their own tables and
  are not affected. Vulnerability findings and scan records are the exception, as above.
- The device's own activity feed (the Activity view) starts at the oldest surviving event.

## Taking a snapshot on purpose

`POST /api/v1/archive/devices/:deviceId/snapshots`, or `cloudable snapshots take
<device>`. `createSnapshot` has supported `trigger: "manual"` since it was written and
nothing ever called it — the only ways to produce a snapshot were archiving a device or
upgrading it, both destructive. So "keep a copy before I do something" and "let me look at
what is on here" were impossible without tearing the device down.

Defaults to `scope: "shallow"`: a snapshot taken deliberately is nearly always about the
data, and the persistent volume is the whole of what cannot be rebuilt.

**Never quiesced.** Stopping someone's running device to take a snapshot they asked for
would be a worse surprise than a crash-consistent copy — which is what pulling the power
gives you, and what ext4 journals for. `archiveDevice` still quiesces, because there the
device is going away anyway.

## Snapshot contents

A snapshot is a real copy of real disks. `createSnapshot` calls
`ProvisioningService.snapshot()` and records what comes back — the provider's own id for
each copy, and the real total size. It did not always: it used to insert a row and stop
there, stamping every row with a hardcoded 32 GiB, which is why the console showed the
same "34.4 GB" against every snapshot in the system and why six rows in production stand
against two actual Azure objects.

**`scope` — what was captured:**

| Scope | Disks | Use |
|---|---|---|
| `full` | OS disk + persistent disk | The device can be put back exactly as it was. Always used for archive: the device is going away, so there is no later chance. |
| `shallow` | persistent disk only | Smaller and faster. `/home` is on the persistent disk, so this is a complete copy of the part that cannot be rebuilt, not a lesser copy of the same thing. |

Do not confuse this with `snapshot.restored`'s `mode` (`data` / `config` / `full`), which
is what a RESTORE writes back. They share the word "full". A `shallow` snapshot can never
serve a `full`-mode restore, because there is no OS disk in it.

`capturedDisks` holds one entry per copied disk (`kind`, `externalId`, `sizeBytes`). An
empty array means the provider copied nothing — a device whose infrastructure was already
gone, or the docker adapter, which has no disks to copy. Such a row can neither be
restored from nor deleted at expiry, and `containsData` is false to say so. Every row
written before this change has an empty array.

`containsConfig` is **false** on every row, because nothing captures configuration. It used
to be hardcoded `true` on the reasoning that "the device's desired state lives in this
database, not on either disk" — but the database holds the state a device has NOW, not the
state it had when the snapshot was taken, so there was never anything a restore could read.
Every snapshot in production was labelled `data+config` in the console and the CLI on the
strength of that.

`docs/spec.md` does describe a snapshot as holding "volume data **plus** device desired
state and configuration". That remains unbuilt: the gap is the capture, not the flag.
Serialising the resolved settings and manifest into the row makes this a real `true` and
makes `mode: "config"` buildable at the same time.

**`quiesce` — whether the device was stopped first.** Archive stops the device and gets
a clean copy. An upgrade cannot — the device has to stay up until `reimage` replaces
it — so a pre-upgrade snapshot is crash-consistent, the same guarantee as pulling the
power cord. It is a parameter at the call site rather than a decision buried in the
adapter, because it is what someone needs to know when a restore comes back unclean.

Region is inherited from the device's own region, never independently chosen.

**Ordering: snapshot first, then tear down.** `archiveDevice` copies the disks before
`ProvisioningService.archive()` deletes anything. It used to run the other way round. Both
orderings can fail, and this one fails safely: a copy plus a live device is something
reconcile can finish, while a deleted device and no copy is not recoverable by anything.

Cloudable never stores customer secrets: secret bindings are
injected at runtime and never written to disk — so a snapshot's "config" never includes
secret *values*, only the *bindings* (which secret store, which pointer) a device's
desired state declares. See "Restore modes" below for why reattaching those bindings is
treated as meaningfully more dangerous than the data/config it captures alongside them.

## Restore modes — escalating approval

`restoreSnapshot(snapshotId, mode, requestedByPersonId, targetDeviceId, reason,
confirmSecretBindings?)` (`domain/archive/restore.ts`) is gated by `ApprovalService`
(unit 5) before anything happens: it always calls `ApprovalService.request({actionType:
"snapshot_restore", ...})` and only performs the restore — i.e. writes
`snapshot.restored` — once that request's `status` is `"approved"`.

**The escalation problem this unit had to solve:** approval mode (`none` / `single` /
`dual`) is policy resolved *per action type*, and every restore — data, config, or
full — shares the single action type `"snapshot_restore"`. `ApprovalService.request()`
has no parameter for *which* restore mode is being requested, so the generic service
cannot by itself make a full restore harder to approve than a data-only one.

**The rule this unit implements** (`domain/archive/approval-escalation.ts`,
`resolveRestoreApprovalFloor`) sits in front of that generic gate, expressed as a MINIMUM
mode per restore mode:

| Restore mode | Approval floor | Rule |
|---|---|---|
| `"data"` | `"none"` (no floor) | The org's own policy (`approval_mode:snapshot_restore`, `ApprovalService`'s own setting, default `"single"`) applies unmodified — spec explicitly allows this to resolve as low as `"none"` if the org configures it that way |
| `"config"` | `"single"` | At least one approver even if the org configured `"none"` for `approval_mode:snapshot_restore` |
| `"full"` | **always `"dual"`, hardcoded** | Deliberately ignores org policy entirely — reattaching secret bindings is meant to be the hardest restore to reach, independent of whatever the org has configured for the other two modes. This satisfies the spec's "never resolves below `single`" floor trivially, by never resolving below `dual`. |

The resolved floor is passed to `ApprovalService.request()` as `requiredModeFloor` and
enforced there structurally: the org's configured mode is clamped UP to this floor,
never down, so `"full"` always resolves to `"dual"` — and `"config"` always to at least
`"single"` — no matter how permissively the org has configured
`approval_mode:snapshot_restore`. An earlier revision of this unit could only stuff the
resolved floor into the approval's `reason` text for audit visibility, since
`ApprovalService.request()`'s payload had no way to carry it structurally — that gap is
closed; `requiredModeFloor` is a real, enforced parameter now. It's the same FLOOR
concept `domain/elevation/policy.ts`'s `requiredApprovalModeFloor` uses for
`admin_access`'s `shell` level, but enforced differently: that unit pre-checks the org's
configured mode and hard-refuses the request outright if it doesn't already satisfy the
floor, while `requiredModeFloor` here clamps the mode up automatically so the request
always proceeds at (at least) the floor rather than being rejected.

Restore also no longer resolves its own, separate copy of "the org's
policy" via `archive.restoreApprovalMode` — that setting was dead (read but never
written, and its own default disagreed with `ApprovalService`'s) and has been removed;
`approval_mode:snapshot_restore` (resolved inside `ApprovalService.request()` itself) is
the only real gate.

**`mode: "full"` never reattaches secret bindings as a byproduct.** Independent of the
approval gate above, `restoreSnapshot()` requires the caller to pass
`confirmSecretBindings: true` for `mode: "full"` — an explicit, separate acknowledgement,
never defaulted and never inferred from `mode` alone. Omitting it fails with
`FullRestoreNotAcknowledgedError` (`400`) **before an approval is even requested** — a
data or config restore can never silently escalate into reattaching secrets just because
a caller reused a request shape.

**Every restore writes an event, but only once it actually happens.** If
`ApprovalService.request()` returns:

- `"approved"` — the restore happens and `snapshot.restored` is written, with
  `{mode, targetDeviceId, approvalId}`.
- `"rejected"` or `"expired"` — `restoreSnapshot()` fails with `RestoreNotApprovedError`
  (`403`). Nothing is written to `snapshot.restored` (unit 5's `ApprovalService` is
  responsible for its own `approval.denied`/`approval.expired` events).
- `"pending"` — a legitimate, non-error outcome for single/dual-mode restores awaiting a
  human decision. `restoreSnapshot()` returns `{..., restored: false}` and writes nothing
  further. Completing the restore once that decision later lands is out of this unit's
  scope — see "What this unit does not do" below.

**What "performing the restore" means:** the provider work, then the record — in that
order, and only in that order. `restoreSnapshot` validates eligibility, enforces the
approval gate, calls `ProvisioningService`, and writes `snapshot.restored` **only if that
succeeded**. A failure records the device as `error` with the reason, leaves the restore
request un-completed so it can be retried, and writes no event.

For a long time this paragraph said the opposite: the unit "does not reach into a cloud
API", and the mechanical work was "desired-state work for the reconciliation loop". That
loop no longer exists — it was removed when invariant 10 became "no background loop
mutates a device" — and in the meantime every restore wrote a permanent audit record that
a device had got its data back while nothing touched the device.

### Targets

A restore names what it lands on:

| Target | What happens | Approval floor |
| :-- | :-- | :-- |
| `new_device` | A device is provisioned with `/home` from the snapshot. Nothing existing is touched. Requires an explicit `ownerPersonId`, and it must be the snapshot device's current owner: a person's data is never restored to someone else. A device with no owner (offboarded) cannot be restored to anyone. | the mode's own floor |
| `existing_device`, archived | Its VM, disks, NIC and IP were deleted by `archive()`, so they are rebuilt. The row un-archives. | the mode's own floor |
| `existing_device`, live | Its current data disk is **destroyed** and replaced. Requires `confirmDestroysData: true`. | always `dual` |

Restoring into a new device is what makes a live device's snapshot useful: you get a
parallel device rather than an overwrite.

The OS disk is always fresh from the catalog image — never cloned from the snapshot — so a
restored device inherits no host keys or on-disk identity. That is also what makes the
data disk swap work at all: `/etc/fstab` names the old disk by UUID and cloud-init skips
itself once `/home` is a mountpoint, so only a genuine first boot rewrites it.
`homeVolumeSection` then adopts the restored disk rather than reformatting it, because
`blkid` finds a filesystem and the `.cloudable-home-volume` marker is already there.

### Only `data` works

`config` and `full` are refused with `RestoreModeUnsupportedError`. Neither could ever have
done anything:

- **`config`** — the gap is on the *capture* side. `docs/spec.md` says a snapshot holds
  "volume data plus device desired state and configuration", and the `snapshots` table
  stores no configuration at all. `containsConfig` now says so rather than claiming
  otherwise. Fixing it means capturing it, which only helps snapshots taken afterwards.
- **`full`** — reattaches secret bindings, and nothing in this build ever writes a secret
  binding.

Both used to pass the approval gate — `full` at dual sign-off — and write
`snapshot.restored`.

**Resuming a pending restore:** `resumeRestore(approvalId, orgId)`
(`POST /api/v1/archive/restores/:approvalId/sync`, `cloudable snapshots restore-sync`)
picks up a restore whose approval was decided later, and does the same provider work in
the same order. A new-device restore creates its device **here**, not at request time:
provisioning one for a restore nobody had approved is exactly what the gate is for.

## Changing a device's size

A device's size is chosen when it is created, and can be changed later (`domain/device/resize.ts`):

- The owner or an admin asks for a new size (`POST /api/v1/devices/:id/resize`, the device
  page's Resize button, or `cloudable devices resize`), with a reason.
- A `device_resize` approval decides. The mode is on the Organisation page; the default is one
  approver. A bigger size costs money every hour, so it is a decision.
- Checked before anyone is asked: the size must be in the catalog and able to run the device's
  image, and it must differ from today's. A profile that locks the size wins
  (`size_fixed_by_profile`), and so does a base profile it extends. A size the profile only starts with does not: the device may move
  away from it. A local Docker device cannot be resized.
- Once granted, in the background: Azure deallocates the VM, sets the new size, and starts it again
  if it was running. Disks, network and managed identity stay, so `/home` and the agent's identity
  are untouched. It takes a few minutes. If setting the size fails, the VM is started again on its
  old size.
- Recorded as `device.resized` or `device.resize_failed` (with Azure's reason, also on the
  device's `cloud_devices.lastError`).

### Seeing why a device is slow

`GET /api/v1/devices/:id/compute` (the owner or an admin; the device page's Compute card, or
`cloudable devices compute`) returns a week of hourly CPU use from Azure Monitor and, on a
burstable B-series size, its CPU credits: the balance now and how many hours it had none and ran
at its base rate. It reads them with the control plane's own identity, which needs
`Microsoft.Insights/metrics/read` on the devices' resource group ("Cloudable Machine Operator",
applied by hand as Owner). Without it, the card says so instead of showing numbers.

## Stopping and starting a device

A device can be stopped to save money and started again later (`domain/device/power.ts`).

- The owner or an admin does it: the device page's Stop and Start buttons,
  `cloudable devices stop` / `start`, or `POST /api/v1/devices/:id/stop` / `start`. No
  approval. Stopping saves money, and starting brings back what was already approved.
- **This is not idle suspend.** CLAUDE.md rules out idle suspend in v1, meaning anything that
  stops a device by itself: on a timer, on inactivity, on a schedule. Nothing here does that.
  A device stops only because a person pressed Stop, and that is recorded (invariant 10).
- Stopping on Azure deallocates the VM. No compute is billed; the disks are still billed. Disks,
  network and managed identity stay, so Start brings the device back exactly as it was and its
  agent re-attests as the same device. On local Docker it is `docker stop` / `docker start`.
- The call returns `202` at once. The provider work takes a few minutes and runs in the
  background, like a resize. Until it is done the device still reads its old `state`, and
  `powerTransition` says `stopping` or `starting`. The console shows that and refreshes.
  The in-progress marker lives in the control plane's memory: if the control plane restarts
  mid-way, the status refresh pass reads the real power state from Azure a minute later.
- Recorded as `device.stopped` (`initiator: "user"`) or `device.started`, with the person as
  the actor. If the provider refuses, the state stays, the reason goes on `cloud_devices.lastError`, and
  `device.stop_failed` or `device.start_failed` is recorded.
- Refused, with a sentence that says what to do: stopping a device that is not running,
  starting one that is not stopped, either while one is already under way, and either on an
  archived device.

What a stopped device means everywhere else:

- **Sessions.** Stopping ends the device's open terminal, file and SSH sessions at once. New
  ones are refused while it is stopping or stopped: "The device is stopped. Start it first."
- **Restart and upgrade** are refused on a stopped device. Start it first. An upgrade builds a
  new VM, which would start a device its owner switched off.
- **Resize** works on a stopped device, which stays stopped. **Archive** works too.
- **Status refresh** reads a stopped device's power state like any other and never starts it.
  A deallocated VM reads `stopped`, and so does an exited Docker container.
- **Compliance.** `devices-reporting` does not count a stopped device as silent. The
  vulnerability check does not fail it for a missing scan; it scans after its next start.
  Checks on what is installed keep reading the last report.
- **Agent work** waits. Agent updates, scans, Ensure installs and package actions all reach a
  device when its agent polls, and a stopped device does not poll. A package action asked
  for while it is stopped stays pending until it is started.

## Where a device's files live — and the one-off migration

`/home` is a mount of the device's **data disk**, not a directory on the OS disk.
This matters because `reimage` (OS upgrade) deletes the VM and its OS disk and
re-attaches the same data disk. Anything on the OS disk is gone at every upgrade,
by design — "persistent paths survive; the OS does not" (`docs/spec.md` §97).

It did not always work that way. Until this landed, the data disk was formatted,
mounted at `/mnt/cloudable-data`, and read by nothing in the entire repo, while
`/home/cloudable` — created by Azure from `osProfile.adminUsername` — sat on the OS
disk. So an upgrade destroyed the person's work and carefully preserved an empty
volume. Production hit this on 2026-09-14 (`device.reimaged`, device `54e3cdde`).

The boot-time half is `homeVolumeSection()` in `services/ProvisioningService.azure.ts`,
which is exported precisely so this runbook quotes one source of truth. Read it before
running any of the below.

### Devices provisioned before this change

**Do not `reimage` such a device until it has been migrated.** The fix takes effect
on a disk that does not exist yet, so shipping it does not rescue existing data — the
upgrade still deletes the OS disk, and the new boot script then mounts an empty data
disk over `/home`. Migrate first, upgrade after.

This is break-glass remediation of a defect, not a new pattern: invariant 10 ("desired
state is edited; live devices are not") still stands. Warn the person first — their
session is killed partway through.

Reach the device with `cloudable connect <device>`, which lands a `cloudable` shell
with passwordless sudo. The migration must stop `cloudable-tunnel-daemon`, which is the
very session running it, so it cannot live in that session's process tree. `systemd-run`
puts it in a transient unit outside the session cgroup — that is the whole trick:

```bash
sudo systemd-run --unit=cloudable-home-migrate --collect \
  --property=Type=oneshot --property=TimeoutStartSec=infinity \
  --property=StandardOutput=append:/var/log/cloudable-home-migrate.log \
  --property=StandardError=append:/var/log/cloudable-home-migrate.log \
  /bin/bash /var/tmp/migrate-home.sh
```

The session dies partway through. Reconnect after the reboot and read the log.

The script is `scripts/migrate-home-to-data-disk.sh` in this repo, not pasted here —
it was inline once and that is exactly how a runbook drifts from the thing it describes.
Its own header carries the run instructions.

The reboot is strongly recommended rather than strictly required. It is the only thing
that proves the fstab entry and the daemon's `RequiresMountsFor=/home` ordering actually
work, and you want to learn that while `/home.pre-cloudable` is still sitting on the OS
disk rather than at the next unplanned reboot. The daemon is already down, so the
incremental downtime is one boot.

**Leave `/home.pre-cloudable` alone** until the person confirms their files are intact,
then remove it by hand. It is free (a rename, not a copy) and it is the only backup.
It is destroyed by the next reimage regardless.

**One lossy edge, tell the person in advance:** `pkill -u cloudable` kills a detached
tmux or editor, so unsaved in-memory state is lost. Files on disk are captured by pass 2.

## Snapshot integrity — does "restorable" mean anything?

`detectMissingSnapshotData()` (`domain/archive/snapshot.ts`) reads every unexpired
snapshot's `capturedDisks` and asks the provider whether each recorded object still
exists. It rides the same leader-elected loop as expiry but on a **30-minute** clock of
its own: it is the only sweep there that leaves Postgres, and at a minute's cadence a
fleet with a thousand snapshots would sustain tens of ARM reads a second forever. Disks
vanishing is a same-day concern, not a same-minute one. Rows where one does not get `dataMissingAt`
stamped and a `snapshot.data_missing` event.

**Why this is not paranoia.** A row names its copies by `CapturedDisk.externalId`, and
until this nothing ever re-read those ids. Production had two rows pointing at objects
since replaced or cleaned up, both still reading `restorable` with a live Restore button.
Pressing it would have gone through approval — up to dual sign-off — to restore nothing.

It is the third time this class of bug has been fixed. The first two taught
`getSnapshotSubState` more about the ROW: it captured nothing (`empty`), its retention
elapsed (`expired`). This one cannot be learned from the row at all — only the provider
knows the object is gone — so it needs a sweep rather than a better pure function.

**`data_missing` is not `expired`, and the difference is the whole point.** Expiry means
the data was deleted ON SCHEDULE and is evidence retention worked. `data_missing` means it
went away while the retention window was still open and nothing recorded why. Reporting
one as the other would turn a retention failure into proof of a retention success.

| Sub-state | Means |
|---|---|
| `restorable` | Disks recorded, and the provider still has them |
| `empty` | Nothing was ever captured |
| `expired` | Retention elapsed; data deleted on schedule |
| `data_missing` | Data gone early, cause unknown |

Precedence is `empty` → `expired` → `data_missing` → `restorable`. Expiry outranks
`data_missing` because past the window the data being gone is the expected outcome, and
re-reporting it as a fault would bury the anomalies.

**Flags, never corrects** (invariant 5). `dataMissingAt` is a first-observation stamp and
nothing else on the row is touched — `capturedDisks` keeps the ids that went missing,
because "which object did we lose" is the first question anyone investigating asks. A
provider that cannot answer is treated as "present" and retried next pass: flagging on a
transient failure would put a permanent, wrong mark on a healthy snapshot, and the stamp is
never cleared.

`restoreSnapshot()` refuses a `data_missing` snapshot with `SnapshotDataMissingError`
(409) before requesting an approval, for the same reason it refuses an empty one: a
restore must not consume dual sign-off to put back data that is not there.

**Known gap.** Compliance check #5 ("retention is honoured") does not yet read this. It
treats `snapshot.expired` as proof that deletion happened on schedule, and a snapshot whose
data vanished early is the opposite failure — data that should have been retained was not.
The event and the column now exist to build that on; the check has not been changed.

## Snapshot inspection — reading a snapshot's files

Domain code: `domain/archive/inspect.ts`, `inspect-authorization.ts`,
`inspection-registry.ts`. The reader itself is `apps/control-plane/src/snapshot-fs/`.

Opening an inspection gives a time-boxed, **read-only** session over the snapshot's
persistent disk. It exists for the case the rest of this document creates: someone leaves,
offboarding archives their device, and a file only they had is now inside a snapshot with
no way to reach it short of the Azure portal — outside Cloudable and outside the audit
trail.

### The gate, and why it is not the one live access uses

`isAuthorizedToInspectSnapshot` looks almost exactly like
`tunnel/access-authorization.ts`'s `isAuthorizedForInteractiveAccess`. The difference is
one line, and it is the whole reason this is a separate function.

Both gates now treat a null owner the same way: closed. The live gate used to let anyone in
the org into an ownerless device, on the reasoning that a device waiting for an owner should
not be locked to everyone. But `offboardPerson.ts` clears the owner and **then** archives, so an
ownerless device is usually a departed person's, and its data is theirs.

Both gates also refuse every elevation while `ADMIN_ACCESS_POLICY` is `never`, which is the
default and production's value. So in production only the owner may look. See
`docs/access.md`, "Roles".

`inspect.test.ts` pins both gates on the same ownerless device and asserts both refuse.

Who may look:

| | |
|---|---|
| The device's owner | Directly. Their own data, which they could have read on the live device. |
| Anyone else | Only where `ADMIN_ACCESS_POLICY` allows elevations at all (not production): a granted, unexpired `file_recovery` or `shell` elevation on that device. |
| Nobody owns it | Nobody, except through such an elevation. |

Inspection is not charged an elevation level of its own. It is strictly less than a live
files session — read-only, against a frozen copy rather than a running device — so
requiring more than `file_recovery` would make the safer operation the harder one to
reach, and anyone blocked would restore the snapshot instead, which is a bigger grant.

`ElevationService.request()` never checks device state, so an elevation can already be
requested against an archived device. For an offboarded one nobody is the owner, so
`SelfOwnedDeviceError` cannot fire and every requester goes through approval.

### The gate runs on every operation, not just at open

`list` and `read` re-ask all six questions `openInspection` asked: does the snapshot exist
in your org, did it capture anything, has it expired, is there a persistent volume, is
inspection enabled here, do you still have standing.

That costs two indexed queries per operation and buys the property that matters: revoking
an elevation stops the reads it was holding open **immediately**, rather than within a
minute when `closeSessionsWithLapsedAuthorization` next runs. The sweep still closes the
session — `relay.ts` dispatches on `sessions.method` so an inspection is re-checked with
its own gate rather than the interactive one — but the window between the two is harmless
rather than merely short.

### Permissions are reported, never enforced

On a live device, file operations run as an unprivileged OS user and the kernel decides
what they may touch (`fs-helper.ts`, and `docs/access.md` §4b on why that privilege drop is
the security property).

There is no process and no uid here — just bytes and a parser — so **every byte on the
disk is readable to anyone who passes the gate**, including files mode 600. `FsEntry.mode`
is shown because it is useful evidence about the live device, not because it is applied.

This is why the gate is the whole of the security story rather than one layer of several,
and why it is the part with the tests.

### Reading versus recovering

`read` feeds an editor, so it is capped at 1 MiB and refuses anything with a NUL byte in
the first 8000 — the same two rules a live files session follows, for the same reason: the
content round-trips through a JavaScript string and a binary file would come back subtly
different from what went in.

`download` is the one that answers the use case. The file someone actually needs back is as
likely to be a 40 MiB archive or a database dump as a text note, and if reading inline were
the only route neither could be recovered at all. It returns raw bytes rather than base64
in a JSON body — up to `FS_MAX_TRANSFER_BYTES` (50 MiB), the same ceiling a live session
has.

One consequence: a download failure cannot ride back as `ok: false`, because the body is
the file. Those map to status codes (`404` missing, `409` too large or not a regular file)
carrying the same fixed reason vocabulary, which the console and CLI lift back out so
"too large" still reads as "too large".

### What is readable, and what is not

Only the **persistent disk** — the volume mounted at `/home`. It is `mkfs.ext4` on a raw
device with no partition table (`homeVolumeSection()`), so the superblock is at byte 1024
and there is nothing to parse ahead of it.

The OS disk is not readable in v1. It carries a GPT this build has no parser for, and it
holds the part of a device that is rebuilt from an image rather than the part that cannot
be recreated. A `full` snapshot captures both; only the `data` disk is opened. A snapshot
with an OS disk and no persistent volume fails with `SnapshotDiskNotReadableError`, not a
misleading empty listing.

Paths are the **device's**, not the image's. The image root is `/home`, so
`/home/cloudable/notes.txt` is what a person sees for the file they know by that name. A
path off this disk — `/etc/nginx.conf` — is `not_found`, honestly: it is a real path on the
device, just not on this disk.

Holes and uninitialised extents read as zeroes. The second is a data-leak guard rather than
a nicety: those blocks are allocated and never written, so their contents belong to
whatever used them last.

### One grant per disk, not per session

`revokeAccess` revokes access to the SNAPSHOT, not to a single SAS handed out from it. A
grant per session therefore had every close tear down a capability other sessions were
still using: two people browsing the same snapshot broke each other, one closing a tab
killed the other's live session, and even alone, closing a session and opening another
immediately raced the revoke against the new grant — which is exactly what
`cloudable snapshots ls` does twice in a row, and it failed every other invocation.

`inspection-registry.ts` is therefore keyed by `CapturedDisk.externalId` and holds the set
of sessions reading through it. That also costs one fewer provider round trip per session.

**And the grant outlives its last reader by five minutes.** Revoking the instant a session
closed looked tidy and was wrong: `revokeAccess` is still settling when it returns, so a
`grantAccess` immediately afterwards hands back a SAS the in-flight revoke then kills, and
the next read gets a 403. `cloudable snapshots ls` opens, reads and closes, so running it
twice failed every other time. The evidence was unambiguous — five reads through ONE
session passed five times, while six separate sessions alternated.

So nothing revokes on close. `releaseIdleInspections`, on the expiry daemon's pass, revokes
grants nothing has touched for the grace window; picking an entry back up inside that
window cancels the pending release. The capability still dies, just not in the hot path.

### The grant is never stored

Reading needs a provider read grant — on Azure, a SAS URL from `snapshots.grantAccess`,
which is a working read capability over someone's home directory. **Invariant 1: no cloud
credential is ever stored.** So `inspection-registry.ts` holds it in memory only, keyed by
session, re-grants lazily after a restart, and revokes on every close path. It is a cache
of an expensive handle, never a record of anything.

Azure authorizes `grantAccess` against `Microsoft.Compute/snapshots/beginGetAccess/action`,
which is **not** the `disks/beginGetAccess` the archive path already has. Both are on
`azurerm_role_definition.machine_operator`; a missing one surfaces as an authorization
failure that the Activity Log does not record.

### Audit

Session-level, using the events that already exist: `access.session_started`,
`access.session_ended`, `access.session_denied`, each carrying `method: "snapshot_files"`.
No new event type — the payload union was widened, the type names did not move, and the
catalogue snapshot test passes unchanged, which is the proof (invariant 11).

Refusals are recorded as well as opens. Nothing is emitted per file read, matching the
live-files precedent in `docs/access.md` §4b.

### Policy

`accessMethodsEnabled.snapshotInspect`, default on, org- or device-scoped. Separate from
`files` because the two are worth turning off separately: `files` reaches a live device and
can write to it, this reaches a frozen copy that may have no owner. Neither implies the
other. Turning it off terminates the inspections already open, like the other two methods.

### Not built

- **The OS disk**, as above.
- **Per-path audit.** Deliberate, see above.
- **Local development** needs `FAKE_SNAPSHOT_IMAGE_PATH` pointed at a real ext4 image
  (`apps/control-plane/src/snapshot-fs/__fixtures__/home.img.gz`, gunzipped, for example
  to `.data/home.img`, which git ignores). Docker devices capture no disks, so there is
  otherwise nothing to read. `.env.example` has the command. The e2e snapshot specs skip,
  with a warning, when the variable is unset or the file is missing.

## Actor attribution

`createSnapshot` and `restoreSnapshot`'s own events (`snapshot.created`) are attributed
to the `"system"` actor, since neither function's signature carries a person (both are
exact, load-bearing signatures per the cross-unit dependency note — see below). A restore
that DID complete attributes `snapshot.restored` to the person in `requestedByPersonId`
(a real input to `restoreSnapshot`). `archiveDevice`'s `device.archived` event
uses the requester on the supplied approval, with a fallback to `system` if the approval cannot
be resolved. For SCIM offboarding the requester is `actor_type: idp` with
`actor_id: scim:<token-id>`. Approval decisions record the person who made them.

## BYOC cost estimate — not billing

An archived snapshot is a real Azure disk snapshot billed to the customer directly by
Azure for the hold period. Billing itself is not in v1 — a rough sizing
estimate at creation is fine, but it must not be called billing. `estimateSnapshotCost()`
(`domain/archive/pricing.ts`) is a **pure, synchronous** function:
`sizeBytes * pricePerGbPerDay * daysRemaining`, using a placeholder Azure managed-disk
snapshot price (`$0.05`/GB-month, LRS pay-as-you-go — not pulled from a live price list,
and not from the subscription's own rates). It returns `0` once a snapshot has already
reached its expiry (no remaining hold period to project).

("no real Azure account exists in this build" stood here, and in two code comments, long
after the azure adapter was running devices in production. Snapshots it created are
sitting in `RG-CLOUDABLE-MANAGED` now. Check a claim like that before relying on it.)

The HTTP response (`GET /api/v1/archive/snapshots/:id/cost-estimate`) always carries a
`disclaimer` field alongside the figure. Nothing in this unit calls this feature
"billing" anywhere — in code, comments, docs, or the API shape.

`sizeBytes` is the real total the provider reported, summed across `capturedDisks`. The
`PLACEHOLDER_SNAPSHOT_SIZE_BYTES` constant this paragraph used to describe is gone.

The price constant is still a placeholder, and its own comment used to call it the
*incremental* snapshot price. It is not: `snapshotOf` never sets `incremental: true`, so
these are full snapshots. Full ones bill on the disk's USED data rather than its
provisioned size, which is why a 30 GiB OS disk costs cents. Switching to incremental
would save nothing here anyway — each disk is copied once and then deleted, so there is
never a previous snapshot in the lineage to be a delta against.

## Cross-unit dependency

`createSnapshot(deviceId, trigger, correlationId?)`, `archiveDevice(deviceId,
approvalId?)`, and `restoreSnapshot(input)` are exact, load-bearing signatures — units 16
(offboarding) and 18 (upgrade transactionality) call them directly. `correlationId` on
`createSnapshot` is an optional third parameter (defaults to a fresh ULID), added so a
caller that is itself part of a larger operation — `archiveDevice` does this — can link
`snapshot.created` to its own event under one `correlation_id` without changing the
two-argument contract described in the feature-unit brief.

## HTTP surface

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/v1/archive/devices/:deviceId/snapshots` | Takes a snapshot of a LIVE device now. Body `{scope?}`, default `shallow`. Never quiesced — the device keeps running, so the copy is crash-consistent. |
| `POST` | `/api/v1/archive/devices/:deviceId/archive` | The owner only. An admin archives someone else's device by offboarding them. Body: `{approvalId?}`. `404` if the device doesn't exist or is not the caller's to see, `403` if the caller is not the owner, `409` if it's already archived (archiving is one-way, see "The state machine"). A Mac returns `snapshotId` and `retentionExpiresAt` null; see "A Mac: lost, found, archived". |
| `POST` | `/api/v1/archive/snapshots/:snapshotId/restore` | The device's owner or an admin, onto the same owner only. Body: `RestoreSnapshotRequest`. `404` snapshot or target device not found, `409` expired, `400` full-mode without acknowledgement, `403` a different owner, or a denied/expired approval. |
| `POST` | `/api/v1/archive/snapshots/:snapshotId/legal-hold` | Admin only. Body: `{reason}`. `400` on an empty reason. |
| `POST` | `/api/v1/archive/snapshots/:snapshotId/legal-hold/clear` | Same shape as above. |
| `GET` | `/api/v1/archive/snapshots/:snapshotId` | Returns `SnapshotView`, including computed `subState` and `restoreUnavailableReason`. |
| `GET` | `/api/v1/archive/snapshots/:snapshotId/cost-estimate` | Returns `SnapshotCostEstimateResponse`. |
| `POST` | `/api/v1/archive/snapshots/:snapshotId/inspections` | Opens a read-only inspection. `403` with a stated reason when the caller neither owns the device nor holds an elevation; `409` expired/empty/no readable disk. |
| `POST` | `/api/v1/archive/inspections/:sessionId/end` | Ends one. Succeeds on an already-ended session — several paths end one and any may be second. |
| `GET` | `/api/v1/archive/inspections/:sessionId/list?path=` | Directory listing. Re-authorizes first. |
| `GET` | `/api/v1/archive/inspections/:sessionId/read?path=` | File contents, base64, capped at 1 MiB. Re-authorizes first. |
| `GET` | `/api/v1/archive/inspections/:sessionId/download?path=` | Raw bytes, up to 50 MiB. Re-authorizes first. |

All six are declared in `http/routes/archive.ts` (`ArchiveGroup`, registered in
`http/api.ts`) and implemented in `http/handlers/archive.ts` (`ArchiveLive`, registered in
`server.ts`). Errors that represent Cloudable's own infrastructure breaking (a DB
failure, `EventBus` failing to publish, `ApprovalService.request()` itself erroring —
still a unit-5 stub as of this unit landing) are converted to defects (`500`) rather than
declared wire errors; only errors meaningful to an API caller are typed and mapped to a
specific status code.

## Testing

Pure business logic (`approval-escalation.ts`, `pricing.ts`, `sub-state.ts`) has
colocated `bun:test` unit tests with no external dependencies. The DB-touching functions
(`createSnapshot`, `archiveDevice`, `restoreSnapshot`, `setLegalHold`/`clearLegalHold`,
`computeExpirySweepCandidates`) were verified end-to-end against a real Postgres
(docker-compose, port 5442) and, for the HTTP surface, via `curl` against a running
`apps/control-plane` — see the PR description for the exact scenarios exercised. An
automated `test:integration` suite via `test/testcontainers.ts` was not added: spinning
up Testcontainers under Bun's test runner in this environment hangs rather than
completing (a known Bun/Testcontainers interaction, not specific to this unit's code) —
the same limitation noted by other feature units in this build.
