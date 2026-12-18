import {
  APP_BUNDLE_ID_MAX,
  APP_COPIES_MAX,
  APP_COPIES_PER_APP_MAX,
  APP_COPY_PATH_MAX,
  APP_COPY_VERSION_MAX,
  HARDENING_BASELINE_PATTERN,
  KERNEL_RELEASE_MAX,
  MAX_REPORTED_FINDINGS,
  POSTURE_COUNT_MAX,
  POSTURE_STRING_MAX,
  REPORT_SCANNERS,
  SCAN_COVERAGE_MAX,
  SCAN_FAILURE_REASONS,
  SCAN_SCOPES,
  SCAN_TOOLS,
  VULNERABILITY_ECOSYSTEMS,
  hasControlCharacter,
} from "@cloudable/contracts";
import { HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";

/**
 * The control agent protocol: attest, poll, report — one
 * `HttpApiGroup` mounted at `/api/v1/agent`. Handler implementations live
 * in `../handlers/agent-protocol.ts`, kept separate so this file (imported
 * by both `../api.ts` and the handlers file) never has to import `Api`
 * itself and create an import cycle — mirroring the existing `health`
 * group/handler split (`../api.ts` defines `HealthGroup` inline;
 * `../handlers/health.ts` builds against `Api`).
 *
 * `wake` (the fourth operation, CP → agent) isn't here: `HttpApiEndpoint`
 * only models HTTP verbs, not a websocket upgrade. See `agent-wake.ts`.
 */

/** 401: the credential presented to `/attest` didn't verify. */
export class AttestRejected extends Schema.TaggedError<AttestRejected>()("AttestRejected", {
  reason: Schema.String,
}) {}

/** 401: the bearer session presented to `/poll` or `/report` is missing, malformed, or expired. */
export class AgentUnauthorized extends Schema.TaggedError<AgentUnauthorized>()(
  "AgentUnauthorized",
  {
    reason: Schema.String,
  },
) {}

const AttestPayload = Schema.Struct({
  // `enroll_token` and `device_credential` were added later (decision D8). `join_token` is the
  // legacy stateless key, still accepted. Additive only: deployed agents send the first two.
  method: Schema.Literal("join_token", "managed_identity", "enroll_token", "device_credential"),
  credential: Schema.String,
});

export const AttestSuccess = Schema.Struct({
  bearerToken: Schema.String,
  expiresAt: Schema.String,
  orgId: Schema.String,
  // Wire name, kept: agents already deployed read this key.
  machineId: Schema.String,
  // Only on a successful `enroll_token` attest: the device's own credential, this once.
  // Optional, so older agents that never send an enroll token never see it.
  deviceCredential: Schema.optional(Schema.String),
});

/** One package operation handed to the agent to perform. */
const PendingPackageAction = Schema.Struct({
  id: Schema.String,
  op: Schema.Literal("install", "uninstall"),
  packageName: Schema.String,
  versionPin: Schema.NullOr(Schema.String),
  // For a `nix:` package: the nixpkgs commit to install from.
  nixpkgsCommit: Schema.optional(Schema.String),
});

/** 200 body for `GET /poll` — a 304 (unchanged) has no body. See `docs/agents.md`. */
const ReleaseArtifact = Schema.Struct({ sha256: Schema.String, downloadPath: Schema.String });
const DesiredState = Schema.Struct({
  agentRelease: Schema.optional(
    Schema.Struct({
      version: Schema.String,
      releaseId: Schema.String,
      artifacts: Schema.Struct({
        "linux-x64": ReleaseArtifact,
        "linux-arm64": ReleaseArtifact,
        // Added for the Mac agent. Optional: an image may be built without it.
        "darwin-arm64": Schema.optional(ReleaseArtifact),
      }),
      // The tunnel daemon from the same build. Older agents ignore it.
      tunnelDaemon: Schema.optional(
        Schema.Struct({ "linux-x64": ReleaseArtifact, "linux-arm64": ReleaseArtifact }),
      ),
    }),
  ),
  version: Schema.String,
  // What this device is ALLOWED to have, not an install list — the agent
  // acts on `pendingActions`, never on this.
  packages: Schema.Array(Schema.String),
  settings: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  pendingActions: Schema.Array(PendingPackageAction),
});

/** Mirrors `ConfigState` in `packages/contracts/src/domains/agent-protocol.ts`. */
const ConfigState = Schema.Struct({
  runningAccessMethods: Schema.Array(Schema.String),
});

/** What became of one action the agent collected. */
const PackageActionResult = Schema.Struct({
  id: Schema.String,
  outcome: Schema.Literal("succeeded", "failed"),
  detail: Schema.optional(Schema.String),
  installedVersion: Schema.optional(Schema.String),
  // The OS user the package manager ran as (a Mac's Homebrew owner). A macOS short name.
  // It lands in an event, so it is held to that shape.
  osUser: Schema.optional(Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/))),
});

/**
 * One vulnerability the scanner found. Every string is length-bounded: the body comes from a
 * device, and a report is only as large as these limits and `MAX_REPORTED_FINDINGS` allow.
 */
const VulnerabilityFinding = Schema.Struct({
  vulnerabilityId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
  ecosystem: Schema.Literal(...VULNERABILITY_ECOSYSTEMS),
  packageName: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256)),
  installedVersion: Schema.String.pipe(Schema.maxLength(256)),
  fixedVersion: Schema.NullOr(Schema.String.pipe(Schema.maxLength(256))),
  severity: Schema.Literal("critical", "high", "medium", "low", "unknown"),
});

/** A coverage count: a whole number of packages, bounded. */
const CoverageCount = Schema.Number.pipe(Schema.int(), Schema.between(0, SCAN_COVERAGE_MAX));

/** Mirrors `ScanCoverage`. Sent by a Mac's `brew vulns` scan. */
const ScanCoverage = Schema.Struct({
  checked: CoverageCount,
  skipped: CoverageCount,
  approximate: CoverageCount,
});

/** Mirrors `VulnerabilityScanReport` in `packages/contracts/src/domains/vulnerability-scan.ts`. */
const VulnerabilityScanReport = Schema.Struct({
  scanId: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]{1,64}$/)),
  // `trivy` on a cloud device, `brew-vulns` on a Mac.
  scanner: Schema.Literal(...REPORT_SCANNERS),
  scannerVersion: Schema.NullOr(Schema.String.pipe(Schema.maxLength(64))),
  scope: Schema.Literal(...SCAN_SCOPES),
  startedAt: Schema.String,
  finishedAt: Schema.String,
  outcome: Schema.Literal("completed", "failed"),
  failureReason: Schema.optional(Schema.Literal(...SCAN_FAILURE_REASONS)),
  dbBuiltAt: Schema.optional(Schema.String),
  truncated: Schema.optional(Schema.Boolean),
  findings: Schema.optional(
    Schema.Array(VulnerabilityFinding).pipe(Schema.maxItems(MAX_REPORTED_FINDINGS)),
  ),
  // The scan request this scan answers. Absent on a scheduled scan and from an older agent.
  requestId: Schema.optional(Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]{1,64}$/))),
  // The running kernel at scan time. Absent from an older agent and on a Mac.
  kernelRelease: Schema.optional(Schema.String.pipe(Schema.maxLength(KERNEL_RELEASE_MAX))),
  // What the scan could check. A Mac's scan only; absent from Trivy and an older agent.
  coverage: Schema.optional(ScanCoverage),
});

/** Mirrors `InstalledScanner`. */
const InstalledScanner = Schema.Struct({
  name: Schema.Literal("trivy"),
  version: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64)),
});

/** Mirrors `InstalledScanTool`. */
const InstalledScanTool = Schema.Struct({
  name: Schema.Literal(...SCAN_TOOLS),
  version: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64)),
});

const UpdateObservation = Schema.Struct({
  id: Schema.String.pipe(Schema.pattern(/^[a-f0-9-]{36}$/)),
  observedAt: Schema.String.pipe(Schema.maxLength(64)),
  releaseId: Schema.String.pipe(Schema.maxLength(128)),
  oldVersion: Schema.String.pipe(Schema.maxLength(64)),
  newVersion: Schema.String.pipe(Schema.maxLength(64)),
  status: Schema.Literal("attempted", "succeeded", "failed", "rolled_back"),
  detail: Schema.optional(Schema.String.pipe(Schema.maxLength(512))),
  // Absent from older agents: the agent itself.
  component: Schema.optional(Schema.Literal("agent", "tunnel_daemon")),
});
// Device posture (decision D9). Every fact is optional and nullable: null is "the agent could
// not read it", and a field a later agent leaves out reads the same. Keys this schema does not
// know are dropped, like everywhere in the report, so a later agent can add facts freely.
const postureFlag = Schema.optional(Schema.NullOr(Schema.Boolean));
const postureText = Schema.optional(
  Schema.NullOr(Schema.String.pipe(Schema.maxLength(POSTURE_STRING_MAX))),
);
const postureCount = Schema.optional(
  Schema.NullOr(Schema.Int.pipe(Schema.between(0, POSTURE_COUNT_MAX))),
);
// A Mac's apps found at two or more paths (`AppCopies`). Bounded like the agent bounds it; a
// path or version with a control character is refused, since both reach the audit export.
const PrintableString = Schema.String.pipe(Schema.filter((value) => !hasControlCharacter(value)));
const AppCopies = Schema.Struct({
  bundleId: Schema.String.pipe(
    Schema.maxLength(APP_BUNDLE_ID_MAX),
    Schema.pattern(/^[a-zA-Z0-9][a-zA-Z0-9.+_,-]*$/),
  ),
  copies: Schema.Array(
    Schema.Struct({
      path: PrintableString.pipe(Schema.minLength(1), Schema.maxLength(APP_COPY_PATH_MAX)),
      version: Schema.NullOr(PrintableString.pipe(Schema.maxLength(APP_COPY_VERSION_MAX))),
    }),
  ).pipe(Schema.minItems(2), Schema.maxItems(APP_COPIES_PER_APP_MAX)),
});

const DevicePosture = Schema.Struct({
  collectedAt: Schema.String.pipe(Schema.maxLength(64)),
  platform: Schema.Literal("linux", "darwin"),
  osName: postureText,
  osVersion: postureText,
  diskEncrypted: postureFlag,
  firewallEnabled: postureFlag,
  pendingUpdates: postureCount,
  pendingSecurityUpdates: postureCount,
  autoUpdatesEnabled: postureFlag,
  sipEnabled: postureFlag,
  gatekeeperEnabled: postureFlag,
  screenLockEnabled: postureFlag,
  serialNumber: postureText,
  model: postureText,
  kernelRelease: postureText,
  appCopies: Schema.optional(
    Schema.NullOr(Schema.Array(AppCopies).pipe(Schema.maxItems(APP_COPIES_MAX))),
  ),
});

const ReportPayload = Schema.Struct({
  agentUpdate: Schema.optional(
    Schema.Struct({
      installedVersion: Schema.String.pipe(Schema.maxLength(64)),
      desiredVersion: Schema.NullOr(Schema.String.pipe(Schema.maxLength(64))),
      releaseId: Schema.NullOr(Schema.String.pipe(Schema.maxLength(128))),
      status: Schema.String.pipe(Schema.maxLength(32)),
      observations: Schema.Array(UpdateObservation).pipe(Schema.maxItems(16)),
    }),
  ),
  agentVersion: Schema.String,
  observedAt: Schema.String,
  installedPackages: Schema.Array(Schema.String),
  // A Mac's inventory is stored only when this is set. See `AgentReportRequest`.
  inventoryReported: Schema.optional(Schema.Boolean),
  // Installed on purpose, not as a dependency — see `AgentReportRequest`.
  manuallyInstalledPackages: Schema.optional(Schema.Array(Schema.String)),
  // Declared packages only — see `AgentReportRequest`.
  declaredPackageVersions: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.String }),
  ),
  // What the repository offers for the same set; drives *Ensure latest version*.
  availablePackageVersions: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.String }),
  ),
  openPorts: Schema.Array(Schema.Number),
  configState: ConfigState,
  // The device's own measurement of its filesystems. Absent means the agent could
  // not measure them, which must not be recorded as a measurement of zero — see
  // `AgentReportRequest`. Each half is optional independently: a device can have a
  // readable root and an unmounted persistent volume.
  volumeUsage: Schema.optional(
    Schema.Struct({
      persistent: Schema.optional(
        Schema.Struct({ usedBytes: Schema.Number, totalBytes: Schema.Number }),
      ),
      root: Schema.optional(Schema.Struct({ usedBytes: Schema.Number, totalBytes: Schema.Number })),
    }),
  ),
  // The label from the device's own stamp file. Validated against the same pattern the
  // agent applies, because it is written to a column that an audit export prints.
  hardeningBaseline: Schema.optional(
    Schema.String.pipe(Schema.pattern(HARDENING_BASELINE_PATTERN)),
  ),
  // Optional: an older agent never sends it. See `DevicePosture` above.
  posture: Schema.optional(DevicePosture),
  actionResults: Schema.optional(Schema.Array(PackageActionResult)),
  // Every apt source found on the device, and the approved repositories it has in place.
  // Bounded: a device with hundreds of sources is misreporting, not configured.
  aptSources: Schema.optional(
    Schema.Array(
      Schema.Struct({
        file: Schema.String.pipe(Schema.maxLength(512)),
        uri: Schema.String.pipe(Schema.maxLength(2048)),
      }),
    ).pipe(Schema.maxItems(256)),
  ),
  aptRepositories: Schema.optional(Schema.Array(Schema.UUID).pipe(Schema.maxItems(64))),
  scanner: Schema.optional(InstalledScanner),
  scanTools: Schema.optional(Schema.Array(InstalledScanTool).pipe(Schema.maxItems(8))),
  vulnerabilityScan: Schema.optional(VulnerabilityScanReport),
});

const ReportSuccess = Schema.Struct({ acknowledged: Schema.Literal(true) });

export const AgentProtocolGroup = HttpApiGroup.make("agent-protocol")
  .add(
    HttpApiEndpoint.post("attest", "/api/v1/agent/attest")
      .setPayload(AttestPayload)
      .addSuccess(AttestSuccess)
      .addError(AttestRejected, { status: 401 }),
  )
  .add(
    HttpApiEndpoint.get("poll", "/api/v1/agent/poll")
      .addSuccess(DesiredState)
      .addError(AgentUnauthorized, { status: 401 }),
  )
  .add(
    HttpApiEndpoint.post("report", "/api/v1/agent/report")
      .setPayload(ReportPayload)
      .addSuccess(ReportSuccess)
      .addError(AgentUnauthorized, { status: 401 }),
  );
