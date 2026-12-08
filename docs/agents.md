# Agents

Two separate daemons run on a Cloudable device. Different trust levels,
different failure domains. This doc covers the **control agent**
in full — it's this repo's `apps/agent` — and the **tunnel daemon** at a
high level only; nothing in `apps/agent` implements it.

## Control agent

Systemd service (`apps/agent/systemd/cloudable-agent.service`), pull-only,
no inbound access ever. One binary, compiled per-arch via
`bun build --compile` (`apps/agent/package.json`'s `build`/`build:arm64`).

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
`credential_replaced`. Any reason with a matching row is attributed to that row's org and device.

**The agent picks its secret in this order** (`apps/agent/src/device-credential.ts`):

1. A stored device credential.
2. Else, or when the control plane rejects that credential, an enroll token in `MACHINE_TOKEN`.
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

**Poll** returns `{version, packages, settings, pendingActions}`. `version` is
the device's `desiredStateVersion`, so an unchanged poll costs a `304` with no
body; it is bumped in the same transaction that records an action, which is what
makes the `304` safe. `packages` is what the device is *allowed* to have.
`pendingActions` is the work to do, and collecting it is a write — the same
`UPDATE ... RETURNING` claims and returns the rows, so two polls racing cannot
hand the same install out twice. An action for a `nix:` package also carries
`nixpkgsCommit`: the package's own pin, else the org's `packages.nix.snapshot`.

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
  sends it again. See `docs/vulnerability-scanning.md`.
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
| Control agent | cloud-init at provisioning, downloaded from `/_internal/binaries/`. On a device without cloud-init, the owner or an admin installs it and runs the enroll command | Creating the device | The device's creation events; `device.first_seen` carries the agent version; `device.enroll_token_used` for an enrolled device |
| Tunnel daemon | cloud-init at provisioning, same route | Creating the device | The device's creation events |
| Vulnerability scanner (Trivy) | The agent, after a poll says scanning is on | An admin turning vulnerability scanning on for the org | `org.setting_changed` for `security.vulnerabilityScan.enabled`, with who and when; `device.scanner_installed` for each device, on install and on every update |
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

Adding a component to this list is a deliberate change to this table, to `CLAUDE.md` and to
`docs/spec.md`.

### Posture

Every report carries the device's security posture (decision D9): one OS-neutral object,
`DevicePosture` in `packages/contracts/src/domains/posture.ts`. Read-only. Nothing on the device
changes because of it.

| Field | Linux source | Mac source (next step) |
| :--- | :--- | :--- |
| `platform` | `linux` | `darwin` |
| `osName`, `osVersion` | `/etc/os-release`, `NAME` and `VERSION_ID` | `sw_vers` |
| `diskEncrypted` | Always null. Azure encrypts below the VM, out of the agent's sight | `fdesetup status` |
| `firewallEnabled` | `ufw status` active, else an nftables or iptables input chain that drops or rejects by default | `socketfilterfw --getglobalstate` |
| `pendingUpdates`, `pendingSecurityUpdates` | `apt-get -s dist-upgrade`, a simulation. Security means a `-security` pocket | `softwareupdate -l` |
| `autoUpdatesEnabled` | unattended-upgrades installed, and `APT::Periodic::Update-Package-Lists` and `Unattended-Upgrade` on | SoftwareUpdate preferences |
| `sipEnabled`, `gatekeeperEnabled` | null | `csrutil status`, `spctl --status` |
| `screenLockEnabled` | null | Needs a spike (D10). Null until then |
| `serialNumber`, `model` | null | `system_profiler` |

- **Null means "could not read"**, never "off". A container without ufw, nft or iptables reports
  a null firewall, not a false one.
- **Two speeds.** Most facts are read at most every 10 minutes. Pending updates at most every 6
  hours, and again after a package action. The agent never runs `apt-get update` for this. It
  reads the lists Ubuntu already refreshes daily, so the count is as fresh as those lists.
- **One interface per OS.** `apps/agent/src/posture/collector.ts` picks the collector for the
  OS. `linux.ts` is the only one so far. The Mac collector slots in there.
- **Sanitised before sending.** A string over 128 characters is cut, a count that is not a
  whole number from 0 to 100,000 becomes null. The report schema rejects the whole report on a
  bad value, so one odd reading must not cost the device its check-in.

What the control plane does with it (`apps/control-plane/src/domain/device/posture.ts`):

- Stores it in `devices.posture`, with `posture_reported_at`. A report without `posture` leaves
  both alone.
- Records `device.posture_changed` when a fact changed, with each changed field as `from` and
  `to`. The first posture is marked `initial`. The total pending update count and the
  collection time are not recorded: they move without meaning anything.
- Keeps `security_updates_pending_since`: set at the first report that shows a pending
  security update, cleared at the first that shows none, kept when the count is null. The
  "OS patched" check reads it. A column, so it survives the event retention sweep.
- For a laptop, copies `model` and `osVersion` to `physical_devices`.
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

## Tunnel daemon (build in progress, `apps/tunnel-daemon`)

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

## Automatic control-agent updates

The control-plane image carries both agent architectures and `agent-manifest.json`.
The manifest contains the agent's short commit version, an immutable release identity
(SHA-256 over the build commit and artifact hashes), and filenames/SHA-256 for
`linux-x64` and `linux-arm64`. The public allowlisted binaries endpoint publishes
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
The same installed version is a no-op. Only Linux x64/arm64 targets are accepted.

After a successful normal report, a due update downloads to `<binary>.download`
on the executable's filesystem. Downloads have a size cap, timeout, no redirects,
and must match both the streamed and on-disk SHA-256. The worker exits only after
the verified stage and journal have been flushed. The supervisor rechecks the
checksum, durably copies the current executable to `<binary>.previous`, atomically
renames the stage over the executable, and starts a new worker. It confirms startup
only after the new version completes an authenticated poll/report cycle. The
supervisor stays running during replacement; systemd need not be restarted.
Neither tunnel daemon nor identity, service environment, configuration, scanner
installation, database/cache or scan-state files are replaced.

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
