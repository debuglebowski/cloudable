# Agents

Two separate daemons run on a Cloudable cloud device. Different trust levels,
different failure domains. This doc covers the **control agent**
in full — it's this repo's `apps/agent` — and the **tunnel daemon** at a
high level only; nothing in `apps/agent` implements it. A Mac runs the control agent
only, read-only; see "macOS" below.

## Control agent

Systemd service (`apps/agent/systemd/cloudable-agent.service`), pull-only,
no inbound access ever. One binary, compiled per target via
`bun build --compile` (`apps/agent/package.json`'s `build`/`build:arm64`, and
`build:darwin-arm64` for the Mac). On a Mac it is a launchd daemon instead.

On boot it attests its identity, then loops: poll for work, perform any package
actions it was handed, report observed state, sleep, repeat.

The agent observes, with three exceptions. Its supervisor updates the control-agent
binary to the release bundled by the deployed control plane (see below). `apply-packages.ts` installs and removes
packages. It never decides to. It performs actions the control plane handed it.
A person asked for each one, or a package's approved Ensure setting required it.
The control plane makes that decision, never the agent (see "Ensure settings" in
`docs/inheritance.md`). There is no local convergence towards the manifest, and
the allowed list it receives is not an install list. And
`vulnerability-scan/` downloads and runs the vulnerability scanner, but only while
an admin has scanning switched on for the org (see "Components Cloudable installs
itself" below and `docs/vulnerability-scanning.md`).

### Attestation

An `AttestationMethod` port (`apps/control-plane/src/services/attestation/AttestationMethod.ts`)
with two operations, both on opaque strings:

```ts
interface AttestationMethod {
  readonly method: "join_token" | "managed_identity" | "enroll_token" | "device_credential";
  issueCredential(claim: CredentialClaim): Effect<string, AttestationError>;
  verifyCredential(credential: string): Effect<DeviceIdentity, AttestationError>;
}
```

An Azure device attests with its **managed identity** (below). Every other device, a laptop,
bare metal, a local Docker device, attests with a secret of its own. There are three kinds.

#### Enroll tokens and device credentials

This is how a device without a managed identity gets in (decision D8). Both secrets live in
`EnrollTokenAttestation.ts`.

- **Enroll token** (`cet_...`). The owner or an admin creates one for a specific device: console
  device page, `cloudable devices enroll-tokens create`, or `POST /api/v1/devices/:id/enroll-tokens`.
  It is shown once, with a command to run on the device. It works **once**, for 7 days.
- **Device credential** (`cdc_...`). The first attest with the enroll token spends it and returns
  the device's own credential in `deviceCredential`. The agent keeps it in
  `/etc/cloudable/device-credential` (directory 0700, file 0600, root only) and attests with it
  from then on.

Only SHA-256 hashes are stored, in `enroll_tokens` and `device_credentials`. Both secrets are 32
random bytes, so a slow password hash adds nothing. No list, log or event ever carries a secret.

Each one can be cancelled on its own:

- Revoking an unused token (`device.enroll_token_revoked`) means nobody can enroll with it.
- Revoking a credential (`device.credential_revoked`) makes the device's next attest fail with a
  401 and `agent.attestation_failed`. The bearer session it already holds runs out within 15
  minutes. To let the device back in, create a new enroll token and run its command.
- A device has one working credential. Enrolling again replaces the old one
  (`device.credential_revoked`, reason `replaced`).

Spending a token is one transaction under a row lock: mark it used, replace any old credential,
issue the new one, write `device.enroll_token_used` and `device.credential_issued`. Two agents
racing with one token get one credential. A token for an archived device is refused before it
is spent. Creating a token is recorded as `device.enroll_token_created`.

Rejection reasons: `malformed_credential`, `unknown_token`, `token_used`, `token_revoked`,
`token_expired`, `device_archived`, `unknown_credential`, `credential_revoked`,
`credential_replaced`, `device_lost` (a Mac reported lost, `docs/lifecycle.md`), and
`join_token_superseded` (see "Legacy join tokens"). Any reason with a matching row is attributed
to that row's org and device.

**The agent picks its secret in this order** (`apps/agent/src/device-credential.ts`):

1. A stored device credential.
2. Else, or when the control plane rejects that credential, an enroll token in `MACHINE_TOKEN`.
   Only a token it has not used yet. Once a token is spent or refused, the agent keeps its hash in
   `/etc/cloudable/device-credential.spent-token` and never sends it again. So a revoked or lost
   device sends one refused attempt per retry, not two.
3. Else the legacy join token in `MACHINE_TOKEN`. Only when no credential is stored: a device that
   enrolled never falls back to a join token, so revoking its credential really stops it.

The **tunnel daemon** never enrolls. It reads the same credential file. While `MACHINE_TOKEN`
holds an enroll token and no credential is stored yet, it waits for the agent to enroll. A device
enrolled this way needs a tunnel daemon from the same release or later.

The enroll command, for an agent under systemd, writes `/etc/cloudable/agent.env`
(`CONTROL_PLANE_URL`, `MACHINE_TOKEN`), removes any old credential file and restarts the agent.

#### Legacy join tokens

A **join token** (`JoinTokenAttestation.ts`) is the old way, still accepted so devices that hold
one keep working. Local Docker provisioning still issues them. It is a self-contained,
HMAC-signed string, `jt.<base64url payload>.<base64url signature>`, verified with
`JOIN_TOKEN_SECRET`. It carries `{orgId, machineId}` and is sent on every attest. `machineId` is
the old wire key, kept so tokens held by deployed devices still verify. A leaked join token
cannot be revoked on its own: only rotating `JOIN_TOKEN_SECRET` kills it, for every device at
once. That is why new devices enroll instead.

**Once a device has enrolled, its join token stops working.** If the device has any device
credential, live or revoked, a join token for it is refused at attest with
`join_token_superseded` and `agent.attestation_failed`. So revoking an enrolled device's
credential cannot be undone by its old join token. A device that never enrolled keeps using its
join token. The verifier itself is unchanged; the check runs in the attest handler.

Unit 4 adds Azure managed identity — a token from IMDS, verified against
the published key set — as a **second** `AttestationMethod` implementation
alongside this one, wired in through the same `attestation` adapter slot in
`apps/control-plane/src/layers.ts`/`server.ts`. Nothing about the port
changes; it was kept free of any join-token-specific assumption
(no database access, no assumption about how the opaque string is
structured) specifically so that could be true.

`verifyCredential` failing is a specific, typed rejection
(`AttestationError` with a method-specific `reason`, e.g. `"malformed_credential"`,
`"invalid_signature"`, `"token_used"`, `"credential_revoked"`),
never a generic crash. The HTTP layer (`apps/control-plane/src/http/handlers/agent-protocol.ts`)
turns that into a 401 (`AttestRejected`) and always emits
`agent.attestation_failed` — this is one of the two event
types the control plane emits itself rather than deriving from agent-
reported state, because the control plane is the party doing the
rejecting. A credential that verifies cryptographically but names a
device that doesn't exist, belongs to a different org, or is archived is
rejected the same way, for the same reason: the signature only proves the
*credential* is genuine, not that acting on its claim is still valid. An enroll token or
device credential names its device through its own row, so the same checks apply to it.

Since a rejected credential might not decode at all, there's often no real
org to attribute the failure event to. `events.org_id` is `NOT NULL`,
so a fully undecodable credential's failure event
uses a documented all-zero UUID sentinel rather than skipping the event —
see `UNATTRIBUTED_ORG_ID` in `agent-protocol.ts`. A credential with a valid
*shape* but wrong signature still gets attributed to its claimed org —
useful for audit, never trusted for authorization.

### Bearer sessions

`POST /attest` doesn't hand the agent its credential back (an enroll is the one exception:
it returns the new device credential once) — it mints a
separate, short-lived **bearer token** (`AgentSessionToken.ts`, 15 minutes
by default, `AGENT_SESSION_TTL_SECONDS`) that the agent caches and sends as
`Authorization: Bearer <token>` on every `/poll` and `/report` call. This is
deliberately a different mechanism from `AttestationMethod`: *which
credential proved the device's identity* is pluggable (managed identity,
enroll token, device credential, legacy join token); *how long the resulting session lasts and how
it's carried* is not, and only ever needs one implementation. Same
self-contained-HMAC-string design as join tokens, for the same reason (no
database round trip, no new schema).

The agent (`apps/agent/src/attestation.ts`) re-attests automatically:
proactively when the cached token is close to expiring, and reactively if
a `/poll` or `/report` call comes back `401`.

### The four protocol operations

One `HttpApiGroup` (`agent-protocol`, `/api/v1/agent/*`):

| Operation | Method | Notes |
|---|---|---|
| Attest | `POST /attest` | Credential → device identity → bearer token. Rejects with 401 + `agent.attestation_failed`, never a crash. |
| Poll | `GET /poll` | Desired state. `If-None-Match` / `ETag`; `304` when unchanged. |
| Report | `POST /report` | Observed state, plus the outcome of any actions it performed. |
| Wake | `GET /wake` (websocket) | Optional fast path, CP → agent. See below. |

A few wire names still say machine. Deployed agents and tunnel daemons send or
read them, so the device rename kept them: `machineId` in the attest response and
the join token, the session token claim `targetMachineId`, and the `MACHINE_TOKEN`
env var on the device. See `docs/spec.md`, "Machine becomes device".

Enrollment added to the attest wire, never changed it: the method values `enroll_token` and
`device_credential`, and an optional `deviceCredential` in the response. An old agent never
sends the first two and never sees the third.

**Poll** returns `{version, packages, settings, pendingActions}`, plus `agentRelease` and
`scanRequest` when they apply. `version` is
the device's `desiredStateVersion`, so an unchanged poll costs a `304` with no
body; it is bumped in the same transaction that records an action, which is what
makes the `304` safe. `packages` is what the device is *allowed* to have.
`pendingActions` is the work to do, and collecting it is a write — the same
`UPDATE ... RETURNING` claims and returns the rows, so two polls racing cannot
hand the same install out twice. An action for a `nix:` package also carries
`nixpkgsCommit`: the package's own pin, else the org's `packages.nix.snapshot`.

`scanRequest` (`{ id, requestedAt }`) is present while a person's "scan now" for this device is
pending and the org has scanning on. The agent runs one scan for each id it has not run one for, and
names the id in that scan's report. An older agent ignores the field. See
`docs/vulnerability-scanning.md`, "Scan now".

`settings` is what the org has configured that the agent acts on. It is empty unless
something applies. `vulnerabilityScan` is present only while the org has vulnerability scanning
on: the schedule, where to pull the vulnerability database from, and the scanner build to install
with its hash; with scope `os_and_tools` also the cargo-auditable build and the vulnix store paths.
`nix` (`{ snapshot }`) is present while the org has a nixpkgs snapshot set, so the agent knows what
*Ensure latest version* means for a `nix:` package. The agent validates every field before acting on it,
because it acts as root. Changing one of those settings bumps `desiredStateVersion` for every
live device in the org, so the `304` stops and the agent reads the new value. The ETag is the
version with the bundled scanner's version appended (`"12+scanner-0.75.0"`) when the image carries
one, and the scan tools' versions after it (`+cargo-auditable-0.7.7+vulnix-1.12.5`), so a control plane that ships a different scanner gives every device one fresh answer
carrying the new release. An agent keeps the last settings it was given and keeps acting on them
across `304`s.

**Report** persists `devices.last_verified_at` and derives events
*server-side* from the observed-state diff — the agent never submits audit
events: a user with root on their own device
could otherwise author their own audit history, and they're exactly the
person the compliance checks exist to catch. Today that derivation is
intentionally simple:

- `last_verified_at` was `NULL` → `device.first_seen`.
- A `scanner` field (the vulnerability scanner as installed on the device) that differs from
  what was last stored → `device.scanner_installed`, with the previous version. The agent never
  says "I installed it"; it reports what is on disk and the control plane notices the change.
- A `scanTools` field (cargo-auditable and vulnix as found) → one `device.scanner_installed` per
  tool whose version differs from `devices.scan_tools`, named in the event's `scanner` field.
- A `vulnerabilityScan` field (the result of a finished scan) → the scan, its findings and a
  `device.vulnerability_scan_completed` or `_failed` event, all in one transaction. The agent
  keeps a result until a report is acknowledged and sends it again if it was not, and `scanId`
  makes the repeat harmless. If the control plane cannot store it, the report fails so the agent
  sends it again. A scan a person asked for carries `requestId`; storing it clears that pending
  request. See `docs/vulnerability-scanning.md`.
- `installedPackages` holds apt packages by bare name, plus global npm, pipx and cargo tools as
  `npm:<name>`, `pipx:<name>`, `cargo:<name>`. The agent asks those managers as the device's own
  user (`runuser`, through that user's shell setup, bounded by `timeout`), at most every five
  minutes. `manuallyInstalledPackages` is `apt-mark showmanual`. See `docs/inheritance.md`.
- `availablePackageVersions` is the version the package repository offers for each allowed apt
  package, from one `apt-cache policy` call. The agent never runs `apt-get update` for it. It
  reads the package lists the device already has. After storing the report, the control plane
  queues any install an Ensure setting needs (`DeviceService.ensurePackages`). An older agent
  does not send this field. Its device gets missing Ensure packages installed, but no Ensure
  latest version updates.
- A `posture` field (the device's security facts) → stored on the device, and
  `device.posture_changed` when a fact changed. See "Posture" below.
- Otherwise, an **in-memory**, per-process diff of `installedPackages` /
  `openPorts` / `configState.runningAccessMethods` against the previous
  report → `device.state_reported` if anything changed, nothing if it
  didn't (a no-op reconcile is not an event).
  `configState` is the "config state" half of "installed packages and
  config state": narrow and cheap-to-observe today — just
  which access methods the agent found an actually-running
  process for, e.g. a web terminal — see `packages/contracts/src/domains/
  agent-protocol.ts`'s `ConfigState` doc comment.

That in-memory cache is a deliberate, documented stand-in, not the final
design: it resets on every control-plane restart (so one spurious
`device.state_reported` per device can follow a deploy — an accepted,
documented false positive) and only holds for a single process (multiple
control-plane replicas would each keep their own). Diffing against
*persisted* last-observed state needs a `packages/schema` column this unit
doesn't own. Unit 6 replaces this with its proper `deriveEvents` pattern;
this unit only had to make the two event types real enough to be useful in
the meantime.

**Wake** is real. `HttpApiEndpoint`/`HttpApiGroup` model HTTP verbs, not a
websocket upgrade, so it isn't part of `AgentProtocolGroup` — instead
`apps/control-plane/src/http/routes/agent-wake.ts` mounts a raw route
directly on the shared `HttpApiBuilder.Router` (the same `HttpRouter`
instance `HttpApiBuilder.serve()` turns into the one running `HttpApp`),
using `@effect/platform-bun`'s `HttpServerRequest.upgrade` getter to
perform the upgrade against that same `Bun.serve` instance — no second
port, no raw `Bun.serve({websocket})` alongside the Effect router.

The route bearer-authenticates the upgrade the same way as `/poll`/`/report`
(but only once, at the upgrade — this channel never carries another message
from the agent to re-verify against), then registers the socket in an
in-memory `WakeRegistry` keyed by `deviceId` and blocks that route's own
fiber until the connection closes, at which point it unregisters. A second
connection for the same device (a reconnect) replaces the first and
actively closes the one it displaces, rather than leaking it.
`WakeRegistry.wake(deviceId)` sends exactly `{"type":"pull_now"}` — the
wire contract in `WakeMessage`
(`packages/contracts/src/domains/agent-protocol.ts`) — to whichever socket
is currently registered for that device, and reports back whether one was
found; nothing in this build calls it yet (poll's own desired state is
still a stub, so there's nothing yet to notify a device about), so the
channel is wired end-to-end but currently idle.

`apps/agent/src/wake.ts`'s `connectWake` is the agent side: it dials out
(the control plane only ever sends on a connection the
agent already opened) with the cached bearer token, and reconnects with
the same full-jitter backoff as the poll/report loop on any drop.
`poll-report-loop.ts` wires its `onPullNow` callback into the sleep
between cycles, so a wake short-circuits the wait instead of the device
sitting out its full ~30s interval — the agent still finds out *what*
changed via the next `poll`, same as before.

**In-memory, per-process, single-replica only** — like `AgentSessionToken`'s
signing secret and `agent-protocol.ts`'s `lastObserved` diff cache,
`WakeRegistry` lives in one control-plane process. A device's wake socket
only exists on whichever replica it happened to connect to; a `wake()` call
handled by a *different* replica finds nothing registered and reports "not
delivered," even though the device is connected — to a sibling. This is a
real gap against
`infra/terraform/control-plane/variables.tf`'s default multi-replica
autoscaling, not just a theoretical one, and there's no metric today that
distinguishes "device not connected anywhere" from "connected to the wrong
replica." Tolerable only because nothing calls `wake()` yet and the whole
channel is spec-optional (a missed wake just means the device waits out
its normal poll interval, same as if this channel didn't exist at all) —
revisit before wiring a real caller in a multi-replica deployment: either
pin the control plane to one replica, or replace this in-memory map with
something shared across replicas (e.g. Postgres `LISTEN`/`NOTIFY`).

### Components Cloudable installs itself

Invariant 4 says software changes only through a recorded decision. A person asks for a package,
or an admin sets it to Ensure installed or Ensure latest version and an approver approves that.
This is the closed list of exceptions: Cloudable's own components, which a governed device needs
in order to be governed. They install without either decision. Anything not in this table is
covered by the invariant as written.

| Component | Put on the device by | Asked for by | Recorded as |
| :--- | :--- | :--- | :--- |
| Control agent | cloud-init at provisioning, downloaded from `/_internal/binaries/`. On a device without cloud-init, the owner or an admin installs it and runs the enroll command. On a Mac, the owner or an admin adds the Mac in Cloudable and runs the printed command on it, which runs `/install/mac.sh` | Creating the device, or adding the Mac | The device's creation events (`device.physical_created` for a Mac); `device.first_seen` carries the agent version; `device.enroll_token_used` for an enrolled device |
| Tunnel daemon | cloud-init at provisioning, same route. Not on a Mac | Creating the device | The device's creation events |
| Vulnerability scanner (Trivy) | The agent, after a poll says scanning is on. Not on a Mac | An admin turning vulnerability scanning on for the org | `org.setting_changed` for `security.vulnerabilityScan.enabled`, with who and when; `device.scanner_installed` for each device, on install and on every update |
| cargo-auditable | The agent, right before a cargo install, and at a scan when the device user has cargo | An admin setting the scan scope to `os_and_tools` | `org.setting_changed` for `security.vulnerabilityScan.scope`; `device.scanner_installed` (scanner `cargo-auditable`) on install and every update |
| vulnix | Nix, asked by the agent at a scan, when the device user has Nix packages | An admin setting the scan scope to `os_and_tools` | `org.setting_changed` for `security.vulnerabilityScan.scope`; `device.scanner_installed` (scanner `vulnix`) on install and every update |

Rules for the scanner row, which exist so this does not become a back door:

- It installs only while the org setting is on. Turning the setting off stops all scanning and
  fetching but removes nothing: the files stay on the device.
- It comes only from the control plane's own image, never from the internet. The agent checks the
  download against the SHA-256 the poll gave it and discards a mismatch.
- An update follows the control plane: a control plane that ships a newer scanner hands the new
  release to every device that has scanning on, and each update is recorded.
- It is not a package. It does not appear in the package manifest, and the undeclared-software
  check does not see it.

The two scan tools follow the same rules, with these differences:

- **cargo-auditable** rides in the control-plane image next to Trivy (`apps/control-plane/Dockerfile`),
  pinned by version and by the SHA-256 the release publishes, and is installed to
  `/opt/cloudable/cargo-auditable`. It is used only by Cloudable's own cargo installs, by full
  path. It is not on the user's PATH, so their own builds do not change.
- **vulnix** is not a file in the image. The poll names one exact Nix store path per CPU
  (`VULNIX_RELEASE` in `domain/vulnerability-scan/scan-tools-release.ts`), and the agent asks Nix
  to fetch it from cache.nixos.org, which Nix does only with the cache's signature. A store path
  names its exact contents, so the pin is the build. It sits in the Nix store, not `/opt`.
- Both are reported in the agent's `scanTools` field. The control plane keeps the last list in
  `devices.scan_tools` and records a change the same way it does for the scanner.

A Mac's vulnerability scan is not on this list, because nothing is installed for it. It runs
Homebrew's own `brew vulns`, as Homebrew's owner, with auto-update off: Homebrew is the owner's
tool, already on the Mac or not, and the scan never installs, updates or upgrades anything. See
`docs/vulnerability-scanning.md`, "Macs".

Adding a component to this list is a deliberate change to this table, to `CLAUDE.md` and to
`docs/spec.md`.

### Posture

Every report carries the device's security posture (decision D9): one OS-neutral object,
`DevicePosture` in `packages/contracts/src/domains/posture.ts`. Read-only. Nothing on the device
changes because of it.

| Field | Linux source | Mac source |
| :--- | :--- | :--- |
| `platform` | `linux` | `darwin` |
| `osName`, `osVersion` | `/etc/os-release`, `NAME` and `VERSION_ID` | `sw_vers` |
| `diskEncrypted` | Always null. Azure encrypts below the VM, out of the agent's sight | `fdesetup status`: "FileVault is On". Still encrypting counts as off |
| `firewallEnabled` | `ufw status` active, else an nftables or iptables input chain that drops or rejects by default | `socketfilterfw --getglobalstate`: any state but 0 is on |
| `pendingUpdates`, `pendingSecurityUpdates` | `apt-get -s dist-upgrade`, a simulation. Security means a `-security` pocket | `softwareupdate --list`, at most once a day. It never downloads or installs. Security means a macOS update within the running major version, a Security Response or Improvement, or Safari. A major upgrade and other software (Xcode tools) are pending but not security |
| `autoUpdatesEnabled` | unattended-upgrades installed, and `APT::Periodic::Update-Package-Lists` and `Unattended-Upgrade` on | `com.apple.SoftwareUpdate` preferences, managed ones first: check, download, critical and config-data installs not turned off, and `AutomaticallyInstallMacOSUpdates` on |
| `sipEnabled`, `gatekeeperEnabled` | null | `csrutil status`, `spctl --status`. A custom SIP configuration counts as off |
| `screenLockEnabled` | null | `sysadminctl -screenLock status`, run as the person at the console (`launchctl asuser`). Null when nobody is logged in at the console, or the read fails (D10) |
| `serialNumber`, `model` | null | `system_profiler SPHardwareDataType` |
| `kernelRelease` | `/proc/sys/kernel/osrelease`, the same as `uname -r` (`7.0.0-1020-azure`). The vulnerability check uses it to tell a kernel that is installed but not running (`docs/vulnerability-scanning.md`) | null |
| `appCopies` | Not sent | The software inventory: apps found at two or more paths, each copy's path and version. See "Software inventory" under "macOS". Optional: an older agent never sends it |

- **Null means "could not read"**, never "off". A container without ufw, nft or iptables reports
  a null firewall, not a false one.
- **Two speeds.** Most facts are read at most every 10 minutes. Pending updates at most every 6
  hours, and again after a package action. The agent never runs `apt-get update` for this. It
  reads the lists Ubuntu already refreshes daily, so the count is as fresh as those lists.
- **One interface per OS.** `apps/agent/src/posture/collector.ts` picks the collector for the
  OS: `linux.ts` or `darwin.ts`. Each command runs as an argv array (no shell), with
  `LC_ALL=C` and a timeout (30 seconds; `softwareupdate` 10 minutes, `apt-get -s` 5). A command
  that fails or times out gives null for its facts.
- **Never blocks a report.** The slow pending-updates read runs in the background. A report waits
  for it at most 5 seconds and otherwise goes out with the last count (null the first time).
- **Try it on a device.** `cloudable-agent posture` prints the posture as JSON and exits. It
  needs no control plane and no root, but a Mac's screen lock reads only for the person at the
  console.
- **Sanitised before sending.** A string over 128 characters is cut, a count that is not a
  whole number from 0 to 100,000 becomes null. The report schema rejects the whole report on a
  bad value, so one odd reading must not cost the device its check-in.

What the control plane does with it (`apps/control-plane/src/domain/device/posture.ts`):

- Stores it in `devices.posture`, with `posture_reported_at`. A report without `posture` leaves
  both alone.
- Records `device.posture_changed` when a fact changed, with each changed field as `from` and
  `to`. The first posture is marked `initial`. `appCopies` is recorded as one value: the bundle
  ids with copies, sorted and joined with ", ", empty when none. So a duplicate appearing or
  going away is on record, and a copy updating itself is not. The total pending update count
  and the collection time are not recorded: they move without meaning anything.
- Keeps `security_updates_pending_since`: set at the first report that shows a pending
  security update, cleared at the first that shows none, kept when the count is null. The
  "OS patched" check reads it. A column, so it survives the event retention sweep.
- For a laptop, copies `model` and `osVersion` to `physical_devices`, and `serialNumber` the
  first time. The serial is never overwritten: the posture still shows a later different one.
- When it reads a posture, it adds two facts the agent cannot see on an Azure device: the disk
  is encrypted (managed disks always are) and the firewall is on (the devices subnet's network
  security group denies all inbound; `docs/hardening.md`, `host-firewall`). Their source is
  `azure_platform`. They are never written back into the stored posture.

**Wire compatibility.** `posture` is optional and additive. An older agent never sends it, and
the control plane keeps the last posture it had (none). An older control plane ignores it: the
report decoder drops keys it does not know. `agent-report-posture.test.ts` checks both through
the real `/report` endpoint.

### Approved apt repositories

`apps/agent/src/apt-repositories.ts`. Only on devices with apt.

The poll's `settings.aptRepositories` lists the org's approved repositories. When a poll
brings fresh settings, and every cycle while the list is not empty (another program can add the
same source later), the agent:

- writes `/etc/apt/keyrings/cloudable-<id>.asc` (the signing key) and
  `/etc/apt/sources.list.d/cloudable-<id>.sources` (deb822, `Signed-By` that key), mode 0644.
  It writes a file only when its bytes differ.
- skips a repository whose URI and suite another file already configures, and removes its own
  copy if it has one. apt refuses every source list when one source has two different
  `Signed-By` keys. This happened in production: Defender's installer writes Microsoft's feed on
  every VM, and a person had added GitHub's. The other file's source still counts as unapproved
  drift; only a `cloudable-<id>` file is approved.
- removes any `cloudable-*.sources` or `cloudable-*.asc` file whose id is no longer listed.
  An absent or empty list removes them all. It never touches a file without that prefix.
- runs `apt-get update` once if it wrote or removed anything. A failure is logged. The next
  fresh poll runs it again.

Each entry is checked before it is written: a UUID id, an `https://` URL with no whitespace, a
valid suite and components, and exactly one armored public key. An invalid entry is skipped and
logged. A repository installs nothing. Packages from it are ordinary package actions.

Every report carries two fields:

- `aptSources`: each enabled source URI in `/etc/apt/sources.list` and the `.list` and
  `.sources` files in `sources.list.d`, with the file it is in. `deb-src` lines and stanzas
  with `Enabled: no` are left out. The control plane decides which sources are allowed.
- `aptRepositories`: the ids whose `.sources` file and key are both in place.

Both are absent on a device without apt.

### Tunnel-signal channel (CP → agent, deliberately not `wake`)

A fifth CP → agent surface, separate from the four-operation agent
protocol above: `GET /api/v1/tunnel/signal`
(`apps/control-plane/src/tunnel/signal.ts` +
`http/routes/tunnel-signal.ts` + `http/handlers/tunnel-signal.ts`),
long-polled continuously by `apps/agent/src/tunnel/signal-listener.ts`.
Its only job: tell a device's
agent *"session `<id>` is waiting, connect now"* or *"session `<id>`,
stop"* — the minimal signal needed once a browser mints a web-terminal/SSH
session (`TunnelServer.mintSession`, see `docs/access.md`) or a policy
disables access (`TunnelServer.terminateSessionsForDevice`), so that fact
actually reaches a connected agent instead of only updating the `sessions`
DB row.

**Why a new channel and not a repurposed `wake`:** `wake` is pinned to
exactly one message, pull now, with no payload — it cannot carry
instructions — and its whole purpose is accelerating the control agent's
*own* desired-state poll cycle above — an unrelated concern to "which
session is waiting." The agent protocol is also pinned to exactly
four operations; there's no fifth slot in that group for "attach to
session X." Bolting a session id onto `wake` would violate both. See
`apps/control-plane/src/tunnel/signal.ts`'s own header comment for the
full reasoning.

**Design: a long poll, not a second websocket.** `agent-wake.ts`'s stub
exists specifically because `HttpApiEndpoint`/`HttpApiGroup` can't model a
websocket upgrade, and wiring one into this skeleton's router was judged
not worth it for `wake`. The tunnel-signal channel sidesteps that same
obstacle rather than solving it: a long poll is a plain `GET` held pending
server-side (`signal.ts`'s `TunnelSignal.next`, a `Deferred` per
in-flight call, ~25s timeout) until a signal arrives or it times out with
`signal: null` — no upgrade needed at all, so it fits `HttpApiEndpoint`
exactly like `/poll`/`/report` do, bearer-authenticated the same way
(`AgentSessionToken`).

**Re-checks the device on every call, not just the bearer session.** A
bearer session can outlive the device it was minted for (up to its own
~15 min TTL — no server-side revocation before then), and unlike
`poll`/`report` — which only ever hand back inert desired-state data or
acknowledge a report — this channel can actively tell an agent "a session
exists, connect to it." So `next`'s handler re-looks the device up
(`DeviceDirectory`, same as `report`'s existence/org check, plus
`attest`'s stricter archived check) on every call and refuses
(`device_not_found`/`device_archived`) rather than keep handing an
archived or reassigned device's agent live tunnel signals for however
long its stale bearer session happens to still verify.

**What's real:** the control-plane service (in-memory per-device
queue + parked-waiter wake-up, unit-tested in `signal.test.ts` including
the interrupted-long-poll cleanup path), the HTTP long-poll endpoint, and
the agent's continuous listener loop (`signal-listener.ts`, unit-tested
for message framing, malformed bodies, and backoff-on-failure). `index.ts`
runs it concurrently with the poll/report loop, with log-only callbacks —
proven end to end over a real Docker network in
`test/agent-connectivity/` (mint a session, confirm the agent's log shows
it received the signal).

Actually *acting* on the signal — opening the reverse tunnel and attaching a
real PTY session — is the separate `apps/tunnel-daemon` binary's job (its own
persistent outbound connection + `session-manager.ts`, not this agent
process). This channel only ever hands the agent a bare session id; it never
carries a session token or any other detail, matching `wake`'s own
no-payload spirit even though it's a different channel.

### Poll/report loop, backoff, and jitter

`apps/agent/src/poll-report-loop.ts`: attest, poll, apply any package actions,
report (observed state + action outcomes), sleep ~30s, repeat.

Actions run one at a time: two `apt-get` processes on one device collide on the
dpkg lock. An action the agent collects and never reports on is expired by the
control plane after five minutes, visibly. The package may be half-installed,
and running the package manager again over an unknown state is not something to
do unasked. So an expired action a person asked for is never retried. An expired
Ensure install is tried again only after the org's retry wait
(`packages.ensureRetryHours`, default 24 hours), the same as a failed one.

On any failure it backs off instead of retrying immediately or on a fixed
schedule:

```
backoff = random(0, min(cap, base * 2^attempt))
```

**Exponential with full jitter, ~10 min cap**, implemented in
`apps/agent/src/backoff.ts` and unit-tested for the invariants that matter:
stays within `[0, min(cap, base·2^attempt)]`, and is genuinely randomized
rather than a fixed delay. The jitter is the part that matters, not the
exponential curve: the failure mode being guarded against is a
synchronised fleet-wide poll storm the moment a control-plane outage ends,
which a fixed or non-randomized backoff would reproduce exactly.

A `401` from `/poll` or `/report` (expired/invalid bearer session) clears
the cached session and re-attests next cycle without necessarily backing
off the *attestation* itself — but a credential the control plane actively
rejects (`AttestationRejectedError`) is logged loudly as needing a human,
since retrying with the same bad credential will never succeed.

### Sleeping devices and `last_verified_at`

**Never fake liveness.** A device that's been asleep — or an
agent that's been stopped, or a device that's lost network — simply stops
reporting. `devices.last_verified_at` only ever advances when `/report`
actually runs, so it's a true "last time we heard from this device," not
a heartbeat interpolated between real reports. The "devices are
reporting" compliance check reads this column directly rather than the
event stream, because a healthy, silent device emits no events at all —
absence of an event is not itself an event.

When a long-asleep device wakes and reports again, `occurred_at` on any
event that report derives (e.g. `device.state_reported`) reflects when
the agent actually observed the change, which can be well before
`recorded_at` (when the control plane wrote it down) — the reason those
two timestamps are separate columns at all.

### Tampering

Root users can stop the agent, patch it, or feed it false state — this is
inherent to giving someone administrative access to their own device, and
is not itself a compliance failure. A stopped agent stops
reporting, which fails the "devices are reporting" check on its own,
without anyone having to notice the tampering specifically. A patched
agent that misreports state is still checkable by contradiction against
what the cloud provider independently reports — out of scope for this
unit, but the reason report bodies are treated as claims to verify (e.g.
against the `devices` row) rather than facts to trust outright.

## Tunnel daemon (`apps/tunnel-daemon`)

The second agent. A genuinely separate app from `apps/agent` (different
trust level, different failure domain) — copy-and-adapt from
`apps/agent`'s conventions (`config.ts`, `backoff.ts`,
`attestation.ts`-style bearer caching), never a shared import, for the same
reason the two are separate processes at all.

- A reverse tunnel over an outbound connection, carrying interactive
  sessions (web terminal, SSH) to the control plane's tunnel endpoint —
  same pull/outbound-only posture as the control agent.
- **The control plane can see web terminal traffic.** Browser TLS
  terminates at the control plane (see `docs/access.md`).
- **Must terminate live sessions on a policy change**, not merely refuse
  new ones: if access is revoked or an elevation expires mid-session, the
  daemon has to actually kill the open connection, not just stop admitting
  new ones.

**Session token verification**: `packages/session-token` is a real, tested,
framework-free package (pure function, `node:crypto` only, no `effect`
dependency) holding the exact byte-level check required: the
agent must validate the signature on every session, including under
load. `apps/control-plane/src/tunnel/session-token.ts`'s `verifySessionToken`
is now a thin wrapper around it (fetches the public key via `Signer`, then
calls the pure check) — the tunnel daemon imports the same package
directly rather than re-deriving the check, closing the exact "two
independent copies of signature-verification logic" risk that would
otherwise exist between the two processes.

**PTY mechanism — decided, with a known limitation**: `Bun.Terminal`
(native, first-party, shipped Bun 1.3.5+), not `node-pty` (confirmed
broken under Bun, `oven-sh/bun#7362`). Spiked empirically on both macOS and
real Linux (`oven/bun:1.3.6-slim`, the pinned production target) before
committing to it:
- Basic I/O, resize (real termios-level size change), full-screen/cursor-
  addressed programs (`less`, confirmed via real ANSI escapes), and forced
  external termination (`Subprocess.kill()` from the daemon side — the
  mechanism policy-triggered session termination depends on) **all work
  correctly**.
- **Known limitation, confirmed reproducible, not yet fixed upstream**: a
  keystroke-generated signal from *inside* the session (Ctrl-C/Ctrl-Z) does
  not reach the foreground process. Tested three independent ways (the raw
  PTY byte, `Subprocess.kill('SIGINT')`, raw `process.kill(pid, 'SIGINT')`
  by the exact reported PID) — all three fail identically, while the same
  direct-kill call works correctly on a plain non-PTY `Bun.spawn`. Confirmed
  unfixed as of Bun 1.4.0. Practical effect: a user pressing Ctrl-C in the
  web terminal to stop a runaway foreground command (e.g. `sleep 100`) sees
  nothing happen; ending the session from the Access page (which *does*
  work, since it uses the daemon's own forced-termination path, not an
  in-session signal) is the only way to regain control.
- **Decision**: ship v1 on `Bun.Terminal` anyway, with this limitation
  documented rather than silently discovered by a user — the alternative
  (shelling out to `tmux`/`screen` as a correctly-behaved PTY host) adds a
  new system dependency on the customer's VM for one keystroke's worth of
  behavior, and is worth revisiting only if this doesn't get fixed
  upstream. Worth filing as a Bun issue.

### Two kinds of session, and one binary that serves both

The daemon carries `method: "terminal"` sessions (a PTY, `pty.ts`) and
`method: "files"` sessions (a filesystem helper, `fs-helper.ts`). Which one
an attach becomes is read from the **verified session token's `method`
claim**, never from the `attach` frame — a token minted for files cannot be
made to spawn a shell by a caller who rewrites the frame, because the frame
is not consulted. That check is what keeps `file_recovery` and `shell`
genuinely different elevation levels rather than two names for one.

**The file helper runs unprivileged, and that is the point.** The daemon runs
as root because `pty.ts` needs root to `su` into an arbitrary OS user. Running
filesystem operations in the daemon process would run them as root, and a
`file_recovery` elevation would then grant strictly *more* than a `shell` one:
readable `/etc/shadow`, readable secret material a `cloudable` shell cannot
touch. `docs/spec.md` §15 puts file recovery below interactive shell precisely
because a shell can read injected secrets — a root file browser inverts that
and makes the cheaper approval the dangerous one.

So `files-session.ts` spawns a child through
`su - <osUser> -c '<self> --fs-helper'` and talks newline-delimited JSON to it
over stdio. One child per session, killed with the session, exactly like a PTY.
`isValidOsUsername` from `pty.ts` is reused verbatim, guarding the same
argv-injection vector on the same `su` call.

**Re-exec rather than a second binary.** `bun build --compile` produces one
executable at one install path, and `process.execPath` inside it is that path —
so `--fs-helper` needs no new build target, nothing extra to install, and offers
no way for the privileged and unprivileged halves to be at different versions on
the same device.

**`index.ts` is a dispatcher with dynamic imports on both branches**, which is
not stylistic. A static import of the daemon's startup path would attest and open
a tunnel merely by *loading* the entrypoint, and the helper has no credentials to
attest with: `su -` resets the environment, so `CONTROL_PLANE_URL` and
`MACHINE_TOKEN` are gone by the time it starts. Every file session would spawn a
child that immediately failed on a missing env var.

See `docs/access.md` for the web terminal / file session / SSH certificate model
this daemon serves, including the wire frames and size limits.

### Staying connected: timeouts, heartbeat, watchdog

On golden-comet (December 2026) the control plane dropped the daemon's websocket and the
close never reached the VM. The daemon waited 31 hours for a close that never came. It
logged nothing, the agent on the same VM worked, and every terminal session to the device
failed with "tunnel daemon not connected". An idle daemon sent nothing, so nothing on the
device could notice. Now:

- **Every network step has a timeout.** Every `fetch` (attest, IMDS, the session-token key):
  30 seconds, body included. The whole attest: 60 seconds. Websocket open (TCP, TLS,
  upgrade): 30 seconds. A step that runs out ends the attempt and the loop backs off and
  dials again.
- **Heartbeat.** Once connected the daemon sends a WebSocket protocol ping every 30
  seconds. Any frame, ping or pong from the control plane counts as alive. Nothing for 90
  seconds: the daemon drops the connection (without a close handshake, which a dead peer
  never completes) and reconnects. The control plane side needs no code: Bun's server
  answers pings by itself, and pings an idle socket and closes it when nothing answers
  (Bun's default websocket `idleTimeout`, 120 seconds), which deregisters the daemon. No
  new frame kind, so daemons on devices today and this control plane keep working with
  each other in both directions.
- **Registry.** The daemon gives up (90 s) before the server does (120 s), so it often
  reconnects while the server still holds the dead socket. The new connection replaces the
  old one, and the old one's late close no longer removes the new one from the registry.
  Sessions on the replaced socket end.
- **Logs.** `tunnel connected to <url>` on every connect, the reason on every disconnect
  (`closed`, `error`, `open_timeout`, `heartbeat_timeout`).
- **Status file.** `/run/cloudable-tunnel-daemon.json`: pid, start time, connected, since.
  The agent reads it to confirm a daemon it replaced came back (next section).
- **Watchdog.** Not connected for 15 minutes (longer than the 10-minute backoff cap): the
  daemon logs `TUNNEL DAEMON NOT CONNECTED` and exits 1, and systemd (`Restart=always`,
  `RestartSec=5`) starts a fresh one. A transient failure of the first attest after start
  is retried in-process with backoff instead of exiting, so a control plane outage does not
  become every daemon restarting every five seconds. A refused credential still exits.

## macOS

A Mac is a physical device (decision D6): a laptop a person holds. Apple Silicon only
(decision D7). The agent attests, polls, and reports its posture and its software. The one thing
it changes is Homebrew packages, through recorded package actions (see "Homebrew actions"). It
changes nothing else on the Mac.

### What runs, and what does not

`apps/agent/src/platform.ts` decides per OS. On a Mac:

| Part | On a Mac |
| :--- | :--- |
| Attest, poll, report, backoff, self-update | Same as Linux |
| Posture | `posture/darwin.ts`, see "Posture" |
| Tunnel daemon, tunnel-signal channel | Not installed, not run. No web terminal or SSH to a Mac |
| Software inventory | `mac-inventory.ts`: apps and Homebrew, read only. See "Software inventory" below |
| Package actions | `brew:` only, as Homebrew's owner: `brew-package-actions.ts`, see "Homebrew actions" below. Any other action that still arrives is reported back as failed, and nothing is installed |
| Packages: apt, Nix, user packages | Not run |
| Apt repositories, open-port and access-method scans | Not run |
| Hardening baseline, volume usage | Not read |
| Vulnerability scan | Trivy is not installed. The agent runs the owner's own `brew vulns` on the org's schedule and on Scan now, as Homebrew's owner, and installs nothing. See "Vulnerability scan on a Mac" below |

The control plane treats the Mac the same way (`devices.kind = 'physical'`):

- It queues package actions for `brew:` names only. Any other name is refused with
  `read_only_device` (a `mac:` app with `invalid_package_name`), before any approval is asked
  for. Ensure settings queue `brew:` entries only. Everything else a cloud device has (stop,
  start, resize, sessions, snapshots, tunnels) stays refused.
- It stores a Mac's software inventory only from a report that says it read one
  (`inventoryReported`). A Mac agent from before inventory sends an empty list it never read,
  and nothing is stored, so "never reported" stays distinct from "reported nothing". No
  baseline is taken: a Mac has no image.
- The Linux-only check leaves Macs out: no unapproved apt sources. "No undeclared software" and
  "vulnerabilities fixed on time" cover Macs. See `docs/compliance.md`.
- Its poll carries the org's scan schedule and any Scan now request, but no scanner release and no
  scan tools: there is nothing for a Mac to install.
- Nothing provisions or reconciles it: the cloud loops only read devices with a `cloud_devices`
  row.

### Software inventory

`apps/agent/src/mac-inventory.ts`. What is installed on the Mac, for the packages table and the
"no undeclared software" check. Reading only: nothing is installed, updated or removed here, and
nothing is written. Installs are "Homebrew actions", below.

| What | Read with | Reported as |
| :--- | :--- | :--- |
| Apps: every `*.app` directly in `/Applications`, and one folder down (`/Applications/Utilities`, a vendor's folder) | `plutil -extract CFBundleIdentifier raw` and `CFBundleShortVersionString` on `Contents/Info.plist`. Reads XML and binary plists alike | `mac:<bundle id>`. An app without a bundle id is skipped. Two copies of one app (two Xcodes) are one entry, with the first copy's version. Every copy goes out as `appCopies` |
| Which apps a cask put there | The Caskroom next to `brew`: `/opt/homebrew/Caskroom` or `/usr/local/Caskroom`. For each cask `brew list --cask` names, each `*.app` in `<cask>/<version>/` that is a symlink into `/Applications`. Disk reads only, no `brew` call | Nothing of its own. An app at such a path is not reported as `mac:`. Its cask, `brew:<cask>`, stands for it |
| Homebrew formulae and casks | `brew list --versions --formula` and `--cask` | `brew:<name>`, without the tap. A formula and a cask with one name are one entry |
| Which formulae were installed on purpose | `brew leaves --installed-on-request`: asked for, and needed by no other formula. Older Homebrew without the flag: `brew leaves` | `manuallyInstalledPackages`, with every app and cask. A tap's formula (`azure/kubelogin/kubelogin`) loses its tap. When neither answers, every formula counts as on purpose |

- **Homebrew runs as its owner.** Homebrew refuses to run as root, and the agent is root under
  launchd. It finds `brew` in `/opt/homebrew/bin` (then `/usr/local/bin`) and runs it as the
  owner of that file: `sudo -n -H -u #<uid> /usr/bin/env HOMEBREW_NO_AUTO_UPDATE=1 ... brew list
  ...`. `list` reads the Cellar; it never updates or downloads. A root-owned `brew` is not run.
  No Homebrew: nothing is reported for it, and that is not an error.
- **Why leaves.** Homebrew's own on-request flag (`brew list --installed-on-request`) is set on
  many libraries that came in for something else. On one Mac it named 95 formulae, folly, glib
  and pixman among them; the leaves named 57. A formula that is not a leaf is reported as a
  dependency and judged through what needs it. So a formula someone asked for that another
  formula also needs (`git`, when something else requires it) is judged through that other one.
- **A cask's app is reported once.** `brew install --cask blender` moves `Blender.app` into
  `/Applications` and leaves a symlink to it in `Caskroom/blender/5.3.0/`. The agent reports
  `brew:blender` and not `mac:org.blenderfoundation.blender`, so allowing the cask covers the
  app. Another copy of the same app at another path is still reported as `mac:`. A cask whose
  app is a real folder in the Caskroom, not a link, leaves the app reported as itself. When
  Homebrew cannot be run, no cask is known and every app is reported as itself.
- **Every copy is seen.** The agent keeps each path of a bundle id with its version. Bundle ids
  found at two or more paths go out in the posture as `appCopies`:
  `[{ bundleId, copies: [{ path, version }] }]`, sorted, empty when there are none. A cask's
  app counts as a copy. Example: iTerm2's cask linked `/Applications/iTerm.app` (3.7.6, it
  updates itself), and `/Applications/iTerm Rosetta.app` (3.4.15, from 2021) sits beside it.
  Bounded: at most 50 bundle ids, 5 copies each, a path of at most 512 characters and a
  version of at most 64. More are left out; a path with a control character is left out. The
  control plane refuses a report outside these bounds. Read with the inventory, so at most once
  an hour. The "no duplicate app copies" check reads it (`docs/compliance.md`).
- **Once an hour.** The inventory is read at the agent's start and then at most once an hour
  (`MAC_INVENTORY_INTERVAL_MS`), and the last reading goes out with every report. A read that
  fails keeps the last one. Each command has a two-minute limit.
- **On the wire.** The same fields a Linux agent sends: `installedPackages`,
  `manuallyInstalledPackages`, and `declaredPackageVersions` for the allowed names only. One new
  optional field, `inventoryReported: true`, says the list is a reading. `appCopies` goes in
  `posture`, optional and additive: an older control plane drops it. When `/Applications`
  cannot be listed the agent leaves it out, and the control plane keeps what it had.
- **Try it on a Mac.** `cloudable-agent inventory` prints the inventory as JSON and exits. It
  needs no control plane and no root. As a normal user, Homebrew is read only when that user
  owns it.
- What the control plane does with it, and how Apple's own apps and Homebrew dependencies are
  judged: `docs/inheritance.md`, "Macs".

### Homebrew actions

`apps/agent/src/brew-package-actions.ts`. The `brew:` package actions the control plane queues: a
person's approved ask, a removal, or an install an Ensure setting needs. Same wire as Linux:
`pendingActions` in the poll, `actionResults` in the next report. The agent never records an
event; the control plane derives `device.package_action_completed` or `_failed` from the result.

| Step | Command, as Homebrew's owner |
| :--- | :--- |
| Can Homebrew be used | `brew --version`, and the owner of the `brew` file against the owner of `/dev/console` |
| Refresh Homebrew's lists, before an install or upgrade, at most once an hour | `brew update --quiet` |
| Formula or cask, and whether it is installed | `brew info --json=v2 --formula <name>`, then `--cask` |
| Install, or upgrade when installed (*Ensure latest version*) | `brew install` or `brew upgrade`, with `--formula` or `--cask` |
| Remove | `brew uninstall --formula` or `--cask`. Not installed: a success, nothing run |
| The version that landed | `brew list --versions` |
| What is newer, for *Ensure latest version*, at most once an hour, in the background | `brew outdated --json=v2`. Never `brew update`, like apt |

- **As Homebrew's owner.** `sudo -n -H -u #<uid> /usr/bin/env ... brew ...`, as for the
  inventory, with `NONINTERACTIVE=1`, `HOMEBREW_NO_INSTALL_CLEANUP=1`,
  `HOMEBREW_NO_AUTOREMOVE=1`, `SUDO_ASKPASS=/usr/bin/false`, and the agent's proxy settings.
  Never as root. One Homebrew command at a time.
- **Formula or cask.** What is installed wins. Otherwise a formula wins over a cask with the same
  name. A cask's success says so in its detail.
- **Long installs.** Each command may run 30 minutes (`brew update` five), then it is stopped
  with SIGTERM, which `sudo` passes on. The control plane expires a collected Homebrew action
  after 40 minutes.
- **No pins.** Homebrew installs only the current version. A pinned install is refused
  (`version_pin_not_installable`); the control plane refuses it earlier still.
- **Failure reasons**, at the start of the action's detail:
  - `homebrew_missing`: no Homebrew, or root owns it. Cloudable never installs Homebrew.
  - `homebrew_too_old`: before 7.0.
  - `homebrew_owner_mismatch`: Homebrew belongs to another macOS user than the one signed in at
    the console. With nobody signed in, Homebrew's owner is used.
  - `needs_admin_password`: a cask that runs a macOS installer (`pkg`, `installer`) when the owner
    has no passwordless sudo, checked before anything is downloaded; or any `sudo` prompt during
    a command. The agent never types a password. The Mac's owner installs it.
  - `not_found`, `timeout`, or Homebrew's own last lines.
- **Who ran it.** Each result names the macOS user whose Homebrew ran it (`osUser`). The control
  plane puts it on the outcome event, so the audit says whose Homebrew changed.
- After a poll's actions the inventory is read again, so the next report shows the change.

### Vulnerability scan on a Mac

`apps/agent/src/vulnerability-scan/brew-scan.ts` (the scan) and `brew-scan-manager.ts` (when).
The same schedule, Scan now, retry wait, background job and report as on Linux
(`scan-manager.ts`); only the scanner differs.

| Step | Command, as Homebrew's owner |
| :--- | :--- |
| Homebrew's version, which is the scanner version reported (`brew-vulns 7.0.17`) | `brew --version` |
| Every finding, and what was and was not checked | `brew vulns --json` |
| Which findings have a fix in a released version | `brew vulns --json --fix-available` |

- Each runs as `nice -n 19 sudo -n -H -u #<uid> /usr/bin/env HOMEBREW_NO_AUTO_UPDATE=1 ...
  brew ...`, with the agent's proxy settings passed on, so OSV.dev is reached the way the agent
  reaches out. A run that passes the 15 minute limit is stopped with SIGTERM, which `sudo`
  passes on to Homebrew.
- The result goes in the next report as `vulnerabilityScan`, with `scanner: "brew-vulns"`,
  findings in ecosystem `brew`, and `coverage` (`checked`, `skipped`, `approximate`). No
  `scanner` field: nothing is installed. No `kernelRelease`.
- The agent's record of its scans is `/opt/cloudable/scanner-state.json`, next to the agent, so
  the uninstall steps remove it.
- Failure reasons: `homebrew_missing`, `homebrew_too_old` (before 7.0), `db_unavailable` (no route
  to OSV.dev), `timeout`, `scanner_error`, `unreadable_output`.
- **Try it on a Mac.** `cloudable-agent vulnerabilities` runs one scan and prints it as JSON. No
  control plane and no root needed; about two minutes.

### Adding a Mac

The owner adds a Mac for themselves, or an admin adds one for any active person in the org
(decision D5). One person can have several Macs; the one-device rule is for cloud devices.

- Console: "Add a Mac" on the devices page. API: `POST /api/v1/devices/physical` with `{ "platform": "darwin" }`, and
  optionally `ownerPersonId` and `name`. CLI: `cloudable devices add-mac [--owner <email|id>]
  [--name <name>]`.
- One transaction writes the device (kind `physical`, state `provisioning`), its
  `physical_devices` row (`enrolled_by_person_id`), a single-use enroll token, and the events
  `device.physical_created`, `device.owner_assigned` and `device.enroll_token_created`.
- The response shows the token once, and the command to run on the Mac:

  ```sh
  curl -fsSL '<control plane>/install/mac.sh' | sudo sh -s -- '<enroll token>'
  ```

  When the control plane serves the installer package, the response also has `macPackage`: the
  package URL and the command that enrolls the Mac once the package is in. `cloudable devices
  add-mac` prints both ways. See "The installer package".

- On the agent's first attest the token is spent and the Mac gets its own credential
  (`device.enroll_token_used`, `device.credential_issued`). Its first check-in moves the device
  to `running` (`device.first_seen`). Its first posture fills `serial_number`, `model` and
  `os_version` in `physical_devices`. No `device.enrolled` event: those three cover it.
- A wiped Mac: create a new enroll token for the same device
  (`cloudable devices enroll-tokens create`), which prints the Mac command again. A lost Mac is
  reported lost first, and needs marking found before it gets a new token.

### The install script

`GET /install/mac.sh` (`apps/control-plane/src/http/routes/install-mac.sh`), served without
authentication, like the binaries. It holds no secret: the token is its argument. The control
plane fills in its own URL, and refuses to serve the script if that URL has a quote, a space,
a backslash or `$`. The script:

1. Checks macOS, Apple Silicon, root, and the token's shape (`cet_` and base64url).
2. Downloads `agent-manifest.json` and the `darwin-arm64` build from `/_internal/binaries/`,
   and checks the build's SHA-256 against the manifest. A mismatch installs nothing.
3. Signs it ad hoc with `/usr/bin/codesign` (see "Code signing").
4. Stops a running agent, installs the binary to `/opt/cloudable/agent`, and drops a half-done
   self-update (`agent.download`, and a journal still before activation).
5. Writes `/etc/cloudable/agent.env` (directory 0700, file 0600): `CONTROL_PLANE_URL` and
   `MACHINE_TOKEN`. A new token removes `/etc/cloudable/device-credential`, so the agent
   enrolls again.
6. Writes `/Library/LaunchDaemons/com.cloudable.agent.plist` and starts it with
   `launchctl bootstrap system`.

It runs from a `main` function called on its last line, so a download cut short runs nothing.
Running it again is safe. With the same or a new token it reinstalls; with no token, and an env
file already there, it reinstalls and keeps the Mac's credential.

curl sets no quarantine flag on what it downloads, so Gatekeeper never sees the binary and no
notarization is needed (checked on macOS 27.2: only `com.apple.provenance`, which blocks
nothing). The script removes `com.apple.quarantine` anyway, in case something else set it. For
IT tools there is the installer package, next.

### The installer package

`GET /install/mac.pkg`, served without authentication, like the binaries. One package for every
Mac, built in CI from the same Mac agent the image serves (`apps/agent/macos/build-pkg.sh`). Its
SHA-256 is in `agent-manifest.json` under `macPackage`, with `signed`, `notarized` and `teamId`.
An image built without a Mac (a local `docker build`) has none, and the route answers 404.

It installs:

| Path | What |
| :--- | :--- |
| `/opt/cloudable/agent` | The agent |
| `/opt/cloudable/uninstall.sh` | Removes everything again (see "Uninstall") |
| `/Library/LaunchDaemons/com.cloudable.agent.plist` | The canonical plist, `apps/agent/launchd` |

`preinstall` stops a running agent. `postinstall` signs the agent ad hoc unless it is Developer ID
signed, drops a half-done self-update, and starts the LaunchDaemon. Apple Silicon and macOS 13 or
later only. The package writes nothing in `/etc/cloudable`.

**Enrollment.** A package cannot carry a per-device enroll token, so the agent it installs starts
and waits, idle, until the Mac is enrolled. It logs once that it waits, and checks for its env
file every 5 seconds. launchd does not restart it in a loop. Two ways to enroll, both need the
token from adding the Mac:

1. On the Mac, as an admin user, after the package:

   ```sh
   sudo /opt/cloudable/agent enroll --url '<control plane>' --token '<enroll token>'
   ```

   It writes `/etc/cloudable/agent.env` (directory 0700, file 0600) and restarts the agent. A new
   token removes the old device credential, so the Mac enrolls again, as with the script.
2. The IT tool writes `/etc/cloudable/agent.env` itself, before or after the package, owned by
   root and 0600:

   ```sh
   CONTROL_PLANE_URL='<control plane>'
   MACHINE_TOKEN='<enroll token>'
   ```

   The idle agent sees it within 5 seconds.

Running the package again upgrades the agent and keeps its env file and credential. Self-update
works the same as after the script.

**Built by** the `mac-package` job of `.github/workflows/rebuild-base-image.yml`, on a macOS
runner, before the image. The Linux image build takes its agent and package as the `mac-agent`
build context (`apps/control-plane/Dockerfile`), so the image serves exactly the binary that is in
the package. The steps:

1. `bun build --compile` the Mac agent from this commit.
2. With Apple's secrets: import both certificates into a temporary keychain
   (`apps/agent/macos/signing-keychain.sh`), sign the agent with the Developer ID Application
   identity, hardened runtime and `apps/agent/macos/entitlements.plist` (JIT, which Bun needs),
   and the package with the Developer ID Installer identity. Both with Apple's timestamp.
3. `pkgbuild` and `productbuild` (`apps/agent/macos/distribution.xml`).
4. With the API key: `xcrun notarytool submit --wait`, then `xcrun stapler staple`
   (`apps/agent/macos/notarize.sh`). Anything but Accepted fails the job, with Apple's log.
5. Delete the temporary keychain, always.

Without the secrets the job builds an unsigned package, says so loudly in the job summary and as
a warning, and does not fail. An unsigned package installs with `sudo installer -pkg` and with IT
tools. Gatekeeper blocks it when someone opens it by hand. Signed and notarized, Gatekeeper takes
it either way.

**Setting the secrets.** The Developer ID belongs to whoever builds the image: a self-hoster uses
their own, or ships unsigned. You need an Apple Developer Program membership (the Account Holder
creates Developer ID certificates).

1. Team id: developer.apple.com, Account, Membership details. Ten characters.
2. Developer ID Application certificate: on a Mac, Keychain Access, Certificate Assistant, Request
   a Certificate From a Certificate Authority, saved to disk. Then developer.apple.com,
   Certificates, +, "Developer ID Application" (profile type G2 Sub-CA), upload the request,
   download the `.cer`, open it to add it to the keychain.
3. Developer ID Installer certificate: the same, with "Developer ID Installer".
4. Export each from Keychain Access (My Certificates, the certificate with its private key, Export,
   `.p12`, with a password).
5. App Store Connect API key: appstoreconnect.apple.com, Users and Access, Integrations, Team Keys,
   +, access "Developer". Note the key id and the issuer id, and download the `.p8` (only once).
6. Set them on the repository that builds the image:

   ```sh
   gh secret set APPLE_TEAM_ID --body 'ABCDE12345'
   base64 -i developer-id-application.p12 | gh secret set APPLE_DEVELOPER_ID_APP_P12
   gh secret set APPLE_DEVELOPER_ID_APP_P12_PASSWORD --body '<.p12 password>'
   base64 -i developer-id-installer.p12 | gh secret set APPLE_DEVELOPER_ID_INSTALLER_P12
   gh secret set APPLE_DEVELOPER_ID_INSTALLER_P12_PASSWORD --body '<.p12 password>'
   gh secret set APPLE_NOTARY_KEY_ID --body '<key id>'
   gh secret set APPLE_NOTARY_ISSUER_ID --body '<issuer id>'
   gh secret set APPLE_NOTARY_KEY_P8 < AuthKey_<key id>.p8
   ```

7. Run "Rebuild control-plane image" (`gh workflow run rebuild-base-image.yml`). The job summary
   says "signed and notarized". Check a Mac with `pkgutil --check-signature` and
   `spctl --assess --type install -v` on the downloaded package.

Signing needs the two certificates, their passwords and the team id; notarizing also needs the
three `APPLE_NOTARY_*` secrets. With only the first five the package is signed and not notarized.
These secrets sign code; they are not cloud credentials (invariant 1 is about cloud access).

**Checked in CI.** The Mac install check builds the unsigned package, serves it from the control
plane, installs it with `sudo installer -pkg`, checks the idle agent, enrolls it with `agent
enroll`, and removes it with `uninstall.sh`. A second job signs the agent and the package with a
throwaway self-signed certificate in a temporary keychain (`scripts/mac-package-signing-check.sh`):
it proves the signing commands, the hardened runtime and the keychain handling. Notarizing is not
checked there; only a real Developer ID can be notarized.

### launchd

`apps/agent/launchd/com.cloudable.agent.plist` is the canonical plist; the install script holds
an exact copy, and `install-mac.test.ts` fails if they differ.

- Runs `/opt/cloudable/agent` as root, at load, and again whenever it exits (`KeepAlive`, at
  most every 10 seconds).
- launchd has no `EnvironmentFile`. The plist sets only `CLOUDABLE_AGENT_ENV_FILE`, and the agent
  reads that file itself (`apps/agent/src/env-file.ts`: `KEY=value` lines, quotes, comments;
  nothing expanded or run). A variable already set wins.
- stdout and stderr go to `/var/log/cloudable-agent.log` (0640). Not rotated yet: the agent logs
  little, mostly errors and backoff.

### Code signing

Apple Silicon runs only signed code. The Mac build that Bun 1.3.6 writes carries a signature
that does not match its contents, so macOS kills it at start (exit 137). That is true for a
native and a cross-compiled build alike. An image built with Apple's secrets serves a Mac build
signed with a Developer ID (see "The installer package"). Otherwise the Mac signs the build ad
hoc itself (`codesign --force --sign -`), after the SHA-256 matched: the install script, the
package's postinstall, and the agent's self-update before it activates a new build. An ad hoc
signature says nothing about who built the binary; the checksum against the control plane's
manifest does that.

A Developer ID signature does, and it is kept (`apps/agent/src/mac-signature.ts`, and the same
rule in the install script):

- A team counts only when the signature verifies against Apple's Developer ID requirement for it
  (`anchor apple generic`, the Developer ID intermediate and leaf, `subject.OU` = the team). A
  self-signed certificate naming a team does not.
- The running agent is Developer ID signed: a new build must be signed by the same team, or it is
  not installed. The self-update is recorded as failed (`could not prepare the staged binary`)
  and the old agent keeps running; the install script stops before it changes anything. So a
  control plane cannot swap a signed agent for code someone else signed.
- The running agent is not: a Developer ID signed build keeps its signature, any other is signed
  ad hoc, as before.
- To go from a signed agent back to unsigned builds (an image built without the secrets), or to
  another team, uninstall and install again.

### Uninstall

Installed from the package: `sudo /opt/cloudable/uninstall.sh`. It runs the steps below and also
removes the package receipt (`pkgutil --forget com.cloudable.agent`). Installed with the script,
as an admin user on the Mac:

```sh
sudo launchctl bootout system/com.cloudable.agent
sudo rm -f /Library/LaunchDaemons/com.cloudable.agent.plist
sudo rm -rf /opt/cloudable /etc/cloudable
sudo rm -f /var/log/cloudable-agent.log
```

That stops reporting. The device stays in Cloudable, and the "devices reporting" check flags it
after 7 days. To take it out of service, archive it (`cloudable devices archive`): that revokes
its credential, so a copy of `/etc/cloudable` cannot report as it, and the check stops counting
it. A Mac that is gone, not retired, is reported lost instead. See `docs/lifecycle.md`, "A Mac:
lost, found, archived".

## Automatic control-agent updates

The control-plane image carries both Linux agent architectures, the Mac build and
`agent-manifest.json`.
The manifest contains the agent's short commit version, an immutable release identity
(SHA-256 over the build commit and artifact hashes), and filenames/SHA-256 for
`linux-x64`, `linux-arm64` and `darwin-arm64`. The two Linux entries are required. The Mac one
is optional to a control plane reading a manifest, so a manifest from before Mac builds still
works; a present but broken one invalidates the manifest like any other. The public allowlisted binaries endpoint publishes
these files, including the manifest. Cloud-init verifies the agent checksum before
installing it. Build both binaries, then run `bun apps/agent/scripts-manifest.ts`
when preparing a bundle outside Docker; Docker does this automatically.

Authenticated `/poll` advertises `agentRelease`. Its release identity participates
in the ETag, so deploying a new control plane invalidates an unchanged device poll.
No GitHub/latest feed, inbound command, new listener or VM reboot is involved.
The org controls versions by choosing its control-plane image, including deploying
an older image to downgrade agents. An image without a valid complete manifest
advertises no update; it never invents hashes or downloads a runtime release.

The compiled agent starts a supervisor and an outbound worker. The worker reports
normally while waiting a deterministic per-device/release delay of up to 15 minutes
from first seeing a release. Offline devices do nothing until they return and
poll; returning devices also stagger rather than joining a catch-up stampede.
The same installed version is a no-op. Only Linux x64/arm64 and Mac arm64 targets are accepted.
The agent picks its own build from the OS and CPU it runs on, and records that target in its
journal when it stages a download, so activation installs what was checked.

After a successful normal report, a due update downloads to `<binary>.download`
on the executable's filesystem. Downloads have a size cap, timeout, no redirects,
and must match both the streamed and on-disk SHA-256. The worker exits only after
the verified stage and journal have been flushed. The supervisor rechecks the
checksum, on a Mac checks or makes the stage's signature (see "Code signing"), durably copies the current
executable to `<binary>.previous`, atomically renames the stage over the executable, and
starts a new worker. A stage that cannot be signed, or is not signed by the running agent's Developer ID team, is removed and the update recorded as failed. It confirms startup
only after the new version completes an authenticated poll/report cycle. The
supervisor stays running during replacement; systemd need not be restarted.
Identity, service environment, configuration, scanner installation, database/cache and
scan-state files are never replaced. The tunnel daemon is, afterwards, by the new agent (next
section).

A candidate that exits or cannot report within three minutes is stopped and the
previous executable is restored with an atomic rename. A supervisor interrupted
during unconfirmed startup restores the backup on its next start. Interrupted or
bad downloads are removed without replacing the executable. Journal writes and
executable/backup renames are fsynced, including the containing directory. Keep
the journal and backup together with the executable when moving an installation.

Interrupted and transiently failed downloads retry after durable five-minute and
thirty-minute cooldowns, at most three total attempts per release. Checksum
failures, exhausted downloads and rolled-back releases are blocked locally;
there is no further automatic retry or restart loop for that release. Normal outbound reporting continues on the old
version. A different release identity can try again once outstanding evidence is
acknowledged. To explicitly retry the same release, first verify its failure
reason, wait for its evidence to appear in the activity feed, stop the service,
remove only `<binary>.update.json` and `<binary>.download`, then start the service.
Do not remove the backup. A malformed journal fails closed and needs operator
repair; it must never be guessed away while a candidate may be unconfirmed.

Reports carry installed/desired versions, release identity, rollout phase and
unacknowledged observations. Device detail exposes `agentUpdate` (last reported
state) and `desiredAgentRelease` (the currently deployed bundle); use
`lastVerifiedAt` to distinguish an offline device from a live rollout.
Pre-updater reports are marked `bootstrap_required`. The control plane records
`device.agent_update` as mandatory tier-1 evidence for attempted, succeeded,
failed and rolled-back transitions, including old/new versions and release
identity. Durable observation IDs, scoped to the authenticated org/device, make
report retries idempotent. Observations survive restart and remain queued until
an acknowledged report; a success observation follows the confirming check-in.
Device statements remain claims from the authenticated agent, like other
observed state, rather than independently verified execution evidence.

### The tunnel daemon is updated with the agent

The manifest also lists the tunnel daemon of the same build, under `tunnelDaemon`
(`linux-x64`, `linux-arm64`, file and SHA-256; the release identity covers them). The
poll's `agentRelease` carries it. Older agents ignore the key and update themselves as before.

Once the agent runs the release's version itself, and only on Linux, it makes the daemon
match (`apps/agent/src/tunnel-daemon-update.ts`). So on deploy day the old agent updates
itself, and the new agent then brings its daemon. That is how a daemon fix reaches devices
that were provisioned before it.

- The daemon is the binary next to the agent (`/opt/cloudable/tunnel-daemon`), run by the
  `cloudable-tunnel-daemon.service` unit. No unit (a local Docker device) or no binary:
  nothing happens.
- Already the release's build (by SHA-256): nothing, and no restart.
- Otherwise: download to `<daemon>.download`, check the SHA-256 streamed and on disk, keep
  the old one as `<daemon>.previous`, rename the new one over it, `systemctl restart` the unit.
- Confirmed when the new daemon's status file says connected, from a process started after
  the restart, within two minutes. Otherwise the old binary goes back and the unit restarts
  again: rolled back. An agent restarted meanwhile finishes the check on its next start.
- A checksum mismatch or a rollback blocks that release on the device. A failed download
  retries after 30 minutes, three attempts in all.
- Recorded as `device.agent_update` with `component: "tunnel_daemon"`: attempted,
  succeeded, failed, rolled back. `oldVersion` is the first 12 hex of the old daemon's
  SHA-256, `newVersion` the release version. Same queue, acknowledgement and idempotency as
  the agent's own observations.

Invariant 4 allows it: the daemon is one of Cloudable's own components.

The agent compat check covers it end to end: a pre-rename agent and daemon in a container
update to this commit's, and the new daemon connects and carries a terminal session
(`systemctl` there is a stand-in, as the container has no systemd).

### Bootstrapping existing pre-updater devices

Agents deployed before this feature cannot act on the new poll field. They need
one final out-of-band installation, for example Azure Run Command (the method
used for golden-comet-bab0 on 2026-11-08). Use
`scripts/bootstrap-agent-updater.sh` as root, passing the HTTPS URL of the org's
control plane and the `releaseId` inspected from its deployed manifest. Optionally
pass the installed binary path (default `/opt/cloudable/agent`). It selects the
architecture, pins the inspected release, stages and checks the download, retains
`<binary>.pre-updater`, atomically replaces the executable and starts the service.
The service must run as root and the executable's directory must be writable;
Azure cloud-init already uses root. Update older custom unprivileged units to the
supplied systemd example first. Preserve all existing environment/identity values.

Verify a fresh authenticated check-in and `agentUpdate.installedVersion` matching
the manifest; systemd `active` alone is insufficient. If bootstrap startup or
check-in fails, stop the service, copy `.pre-updater` to a temporary sibling,
rename it over the executable and start the service. The script restores on an
immediate systemd start failure; the operator verifies first check-in because the
pre-updater installation has no updater journal/health watchdog yet. No reboot,
reimage or scanner reinstall is needed. Future releases then update automatically.
