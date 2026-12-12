import type { AgentRelease, AgentUpdateReport } from "./agent-update";
import type { AptSourceReport } from "./apt-repositories";
import type { DevicePosture } from "./posture";
import type {
  InstalledScanTool,
  InstalledScanner,
  ScanRequest,
  VulnerabilityScanReport,
} from "./vulnerability-scan";

/**
 * Wire types for the control agent protocol: attest, poll,
 * report, and the optional wake fast path. Plain TS types, not Effect
 * Schema — this package stays framework-free so the agent's dependency
 * surface stays thin ("Agent: revisit triggers, not intentions").
 * The control plane's `HttpApiGroup` in
 * `apps/control-plane/src/http/routes/agent-protocol.ts` defines the
 * runtime-validated Effect Schema counterparts of these shapes.
 */

/**
 * The attestation methods wired end-to-end. One
 * `AttestationMethod` port implementation exists per value, dispatched by
 * the control plane's `AttestationRegistryTag` (see
 * `apps/control-plane/src/services/attestation/AttestationMethod.ts`) —
 * both are live concurrently, not a fallback chain.
 */
export type AttestMethod = "join_token" | "managed_identity" | "enroll_token" | "device_credential";

/**
 * Enrollment (decision D8). A person creates a single-use enroll token for one device. The
 * device presents it once, with method `enroll_token`, and gets back its own device
 * credential in `AttestResponse.deviceCredential`. It keeps that in `DEVICE_CREDENTIAL_PATH`
 * and attests with method `device_credential` from then on.
 *
 * `join_token` is the legacy stateless key (`jt.<payload>.<sig>`). Still accepted, so devices
 * that hold one keep working. See `docs/agents.md`, "Attestation".
 *
 * The prefixes let the agent tell the three apart in `MACHINE_TOKEN` without asking.
 */
export const ENROLL_TOKEN_PREFIX = "cet_";
export const DEVICE_CREDENTIAL_PREFIX = "cdc_";
export const LEGACY_JOIN_TOKEN_PREFIX = "jt.";

/** Where the agent keeps its device credential. Root-only. The tunnel daemon reads the same file. */
export const DEVICE_CREDENTIAL_PATH = "/etc/cloudable/device-credential";

/** `POST /api/v1/agent/attest` request: an opaque credential plus which method verifies it. */
export interface AttestRequest {
  readonly method: AttestMethod;
  readonly credential: string;
}

/** `POST /api/v1/agent/attest` response: a short-lived bearer token for subsequent calls. */
export interface AttestResponse {
  readonly bearerToken: string;
  /** ISO 8601. The agent re-attests once a call is rejected past this time. */
  readonly expiresAt: string;
  readonly orgId: string;
  /** Wire name, kept: agents already deployed read this key. */
  readonly machineId: string;
  /**
   * Present only on a successful `enroll_token` attest: the device's own credential, shown
   * this once. The agent stores it and attests with it from then on. Optional and additive:
   * older agents ignore it.
   */
  readonly deviceCredential?: string;
}

/**
 * A package operation the control plane is asking this device to perform.
 *
 * Handed out by the poll, performed by the agent, and reported back on the
 * next report. Each one was asked for by a person, or required by a package's
 * approved *Ensure* setting (invariant 4). The agent does not know or care
 * which: it performs what it is handed.
 *
 * `packageName` is validated against `PACKAGE_NAME_PATTERN` before it is
 * written, again before it is handed out here, and once more by the agent
 * before it spawns anything. The agent runs as root, so this value must never
 * reach a shell, and it never does: the agent spawns an argv array.
 */
export interface PendingPackageAction {
  readonly id: string;
  readonly op: "install" | "uninstall";
  readonly packageName: string;
  /** Exact version to install. Null means whatever the distro's repo offers. */
  readonly versionPin: string | null;
  /**
   * For a `nix:` package, the nixpkgs commit to install from: the package's own
   * pin, else the org's `packages.nix.snapshot`. Absent for other managers, and
   * for a `nix:` package when neither is set, which the agent refuses: an
   * unpinned Nix install would take whatever nixpkgs is newest that day.
   */
  readonly nixpkgsCommit?: string;
}

/**
 * The package name grammar both ends enforce. Matches Debian policy closely
 * enough to be safe (`apt` itself is stricter) and excludes every shell
 * metacharacter, path separator and whitespace character.
 */
export const PACKAGE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9+._-]*$/;

export const isValidPackageName = (value: string): boolean =>
  value.length <= 128 && PACKAGE_NAME_PATTERN.test(value);

/**
 * Where a declared or reported package lives. `apt` is the default and carries
 * no prefix, so every existing name keeps its meaning. The others are written
 * `<manager>:<name>` (`npm:@openai/codex`, `pipx:black`, `cargo:ripgrep`):
 * apt names cannot contain a colon, so the two never collide.
 *
 * `npm`, `pipx` and `cargo` mean globally installed tools, and `nix` a package in
 * the device user's Nix profile, named by its nixpkgs attribute (`nix:ripgrep`,
 * `nix:python3Packages.black`). The agent reports all four. `home` is declaration
 * only: software in the owner's home folder that no package manager knows about
 * (Playwright's Chromium). Nothing scans for it, so it is a record of what is
 * allowed, never a detection.
 *
 * `mac` and `brew` are a Mac's: an app in `/Applications` by its bundle id
 * (`mac:com.google.Chrome`), and a Homebrew formula or cask by its name
 * (`brew:jq`, `brew:visual-studio-code`). The Mac agent reports both. `brew:`
 * is the only thing Cloudable installs on a Mac, through Homebrew, as its owner.
 * `mac:` is declaration only: there is no source for an arbitrary app. An app
 * comes through its cask (`brew:google-chrome`), and its `mac:` entry is then a
 * part of that cask's entry.
 *
 * Which of these Cloudable can install is `INSTALLABLE_PACKAGE_MANAGERS`. Which
 * apply to which kind of device is `packageAppliesToDeviceKind`.
 */
export const PACKAGE_MANAGERS = [
  "apt",
  "npm",
  "pipx",
  "cargo",
  "home",
  "nix",
  "mac",
  "brew",
] as const;
export type PackageManagerName = (typeof PACKAGE_MANAGERS)[number];

/** The managers a Mac has. Every other manager is a Linux cloud device's. */
export const MAC_PACKAGE_MANAGERS: readonly PackageManagerName[] = ["mac", "brew"];

/**
 * Whether a manifest entry can apply to a device of this kind. A Mac (a physical
 * device) has only `mac:` and `brew:` software; a cloud device never has those.
 * An entry that does not apply is left out of the device's packages table, its
 * allowed list and the "no undeclared software" check, so a Linux-only manifest
 * never reads as missing software on a Mac, and the other way round. An unknown
 * prefix applies nowhere.
 */
export const packageAppliesToDeviceKind = (
  packageName: string,
  kind: "cloud" | "physical",
): boolean => {
  const parsed = parseDeclaredPackageName(packageName);
  if (!parsed) return false;
  return MAC_PACKAGE_MANAGERS.includes(parsed.manager) === (kind === "physical");
};

/**
 * Apple's own apps (`mac:com.apple.Safari`, `mac:com.apple.dt.Xcode`) are a Mac's
 * baseline, like the packages a cloud device's image shipped with: never undeclared.
 */
export const isMacBaselinePackage = (packageName: string): boolean =>
  packageName.startsWith("mac:com.apple.");

/**
 * The managers Cloudable can install through, and so the only ones a package
 * can be set to *Ensure* for. One list on purpose: adding a manager here (and
 * teaching `apps/agent/src/apply-packages.ts` its commands) is all the ensure
 * feature needs to cover it.
 */
export const INSTALLABLE_PACKAGE_MANAGERS: readonly PackageManagerName[] = [
  "apt",
  "npm",
  "pipx",
  "cargo",
  "nix",
  // Mac only (`packageAppliesToDeviceKind`): Homebrew, as the owner of its prefix.
  "brew",
];

/**
 * The installable managers that cannot install a chosen version. Homebrew installs only a
 * formula's or cask's current version; an older major version is its own formula
 * (`brew:python@3.12`). So a `brew:` entry with a version pin can be Allowed (the pin is
 * compared as reported), but Cloudable cannot install it: not as Ensure installed, and not
 * when a person asks.
 */
export const MANAGERS_WITHOUT_VERSIONED_INSTALL: readonly PackageManagerName[] = ["brew"];

/** Whether Cloudable can install this declared name at the given pin (null: no pin). */
export const canInstallAtPin = (packageName: string, versionPin: string | null): boolean => {
  if (versionPin === null) return true;
  const parsed = parseDeclaredPackageName(packageName);
  return parsed === null || !MANAGERS_WITHOUT_VERSIONED_INSTALL.includes(parsed.manager);
};

const PREFIXED_NAME_PATTERNS: Record<Exclude<PackageManagerName, "apt">, RegExp> = {
  // npm allows a scope and lowercase names; uppercase is tolerated for old packages.
  npm: /^(@[a-zA-Z0-9][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._~-]*$/,
  pipx: /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  cargo: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
  home: /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  // A nixpkgs attribute path: dot-separated identifiers (`python3Packages.black`).
  // Nix identifiers allow `'`, which is left out: no package worth naming needs it.
  nix: /^[a-zA-Z_][a-zA-Z0-9_+-]*(\.[a-zA-Z_][a-zA-Z0-9_+-]*)*$/,
  // A bundle id: letters, digits, `-` and `.`. Some apps use `_` too.
  mac: /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  // A formula or cask name, without its tap: `python@3.12`, `visual-studio-code`.
  brew: /^[a-zA-Z0-9][a-zA-Z0-9._+@-]*$/,
};

/** Splits a declared name into its manager and bare name. Unknown prefixes return null. */
export const parseDeclaredPackageName = (
  value: string,
): { manager: PackageManagerName; name: string } | null => {
  const colon = value.indexOf(":");
  if (colon < 0) return { manager: "apt", name: value };
  const manager = value.slice(0, colon);
  if (!(PACKAGE_MANAGERS as readonly string[]).includes(manager) || manager === "apt") return null;
  return { manager: manager as PackageManagerName, name: value.slice(colon + 1) };
};

/** Whether Cloudable can install this declared name (see `INSTALLABLE_PACKAGE_MANAGERS`). */
export const isInstallablePackageName = (value: string): boolean => {
  const parsed = parseDeclaredPackageName(value);
  return parsed !== null && INSTALLABLE_PACKAGE_MANAGERS.includes(parsed.manager);
};

/**
 * The grammar a version pin must follow, per manager. Pins end up as package
 * manager arguments on the device (never through a shell), and the `nix` one is
 * spliced into a flake reference, so each is held to what its manager means by a
 * version and nothing more.
 *
 * - apt, npm, pipx, cargo: a version or range, no whitespace or shell syntax.
 * - nix: a nixpkgs commit (40 hex characters). Nix pins a snapshot of the whole
 *   package collection, not a package version; see `packages.nix.snapshot`.
 * - mac, brew: the version the Mac reports (`138.0.7204.101`, `1.7.1_1`, a cask's
 *   `1.95.3,ddc367ed`). Compared as is: a different version is flagged. Homebrew
 *   cannot install a chosen version, so a pinned `brew:` entry is never installed
 *   (`canInstallAtPin`).
 */
const VERSION_PIN_PATTERNS: Record<Exclude<PackageManagerName, "home">, RegExp> = {
  apt: /^[a-zA-Z0-9][a-zA-Z0-9.+~:-]*$/,
  npm: /^[a-zA-Z0-9^~<>=*][a-zA-Z0-9^~<>=.*|-]*$/,
  pipx: /^[a-zA-Z0-9][a-zA-Z0-9.!+*-]*$/,
  cargo: /^[a-zA-Z0-9^~<>=*][a-zA-Z0-9^~<>=.*+-]*$/,
  nix: /^[0-9a-f]{40}$/,
  mac: /^[a-zA-Z0-9][a-zA-Z0-9.+_,-]*$/,
  brew: /^[a-zA-Z0-9][a-zA-Z0-9.+_,-]*$/,
};

export const NIXPKGS_COMMIT_PATTERN = VERSION_PIN_PATTERNS.nix;

/** Whether `pin` is a usable version pin for the package `packageName` (a declared name). */
export const isValidVersionPin = (packageName: string, pin: string): boolean => {
  if (pin.length === 0 || pin.length > 64) return false;
  const parsed = parseDeclaredPackageName(packageName);
  if (!parsed || parsed.manager === "home") return false;
  return VERSION_PIN_PATTERNS[parsed.manager].test(pin);
};

/** The grammar a manifest entry's name must follow: an apt name, or `<manager>:<name>`. */
export const isValidDeclaredPackageName = (value: string): boolean => {
  if (value.length > 160) return false;
  const parsed = parseDeclaredPackageName(value);
  if (!parsed) return false;
  if (parsed.manager === "apt") return isValidPackageName(parsed.name);
  return parsed.name.length > 0 && PREFIXED_NAME_PATTERNS[parsed.manager].test(parsed.name);
};

/**
 * `GET /api/v1/agent/poll` response body (200 only — a 304 has none).
 * Additive fields only, never a breaking reshape.
 *
 * `version` is the device's `desiredStateVersion`, so an unchanged poll is a
 * 304 with no body. It used to be the constant `"v0-stub"`, which meant the
 * 304 path was real but could never fire.
 */
export interface DesiredStateResponse {
  readonly agentRelease?: AgentRelease;
  readonly version: string;
  /**
   * Package names this device is ALLOWED to have. The agent does not install
   * these; it installs what `pendingActions` asks for, which for an *Ensure*
   * package the control plane queues on its own. Sent so the agent can tell an
   * allowed package from an undeclared one locally, and so it knows which
   * versions to report.
   */
  readonly packages: readonly string[];
  /**
   * Org settings the agent acts on, keyed by name. Empty unless something applies.
   * Keys: `vulnerabilityScan` (`VulnerabilityScanConfig`), present only while an admin
   * has scanning turned on for the org; `nix` (`{ snapshot }`); `aptRepositories`
   * (`AptRepositoryConfig[]`), the org's approved apt repositories, absent when none. The agent treats any key it does
   * not know as absent and validates the ones it does, because the value is acted on as root.
   */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly pendingActions: readonly PendingPackageAction[];
  /**
   * A person asked this device to scan now (`ScanRequest`). Present while the request is pending
   * and the org has scanning on. An agent from before scan requests ignores it.
   */
  readonly scanRequest?: ScanRequest;
}

/**
 * Config state observed alongside installed packages — report
 * installed packages and config state. Deliberately narrow, not full
 * configuration coverage: which access methods (e.g. the web
 * terminal) the agent found an actually-running process for at observation
 * time. Cheap to observe and directly checkable against the corresponding
 * desired-state setting the same way `installedPackages` is checked
 * against the declared manifest, once one exists. Additive fields only,
 * same reasoning as `DesiredStateResponse`.
 */
export interface ConfigState {
  readonly runningAccessMethods: readonly string[];
}

/**
 * What became of one action the agent collected.
 *
 * Reported as observed state, never as an audit event: the agent says what
 * happened and the control plane decides what that means and what to record
 * (invariant 12 — a user with root could otherwise write their own history).
 */
export interface PackageActionResult {
  readonly id: string;
  readonly outcome: "succeeded" | "failed";
  /**
   * On failure, the tail of the package manager's own stderr. Surfaced
   * verbatim, because "E: Unable to locate package foo" is the answer and
   * "install failed" is not.
   */
  readonly detail?: string;
  /**
   * The version actually present after an install, when the agent could
   * determine it. Compared against the pin to flag a mismatch — asking for
   * `nodejs 20` and silently getting 18 should not read as a clean install.
   */
  readonly installedVersion?: string;
  /**
   * The OS user the package manager ran as, when it was not root. On a Mac, the
   * macOS user who owns Homebrew. Recorded on the action's outcome event, so the
   * audit says whose Homebrew changed. Absent from older agents and for apt.
   */
  readonly osUser?: string;
}

/** `POST /api/v1/agent/report` request: observed state, submitted after the agent reconciles locally. */
export interface AgentReportRequest {
  readonly agentUpdate?: AgentUpdateReport;
  readonly agentVersion: string;
  /** ISO 8601 — when the agent captured this observation, not when the control plane received it. */
  readonly observedAt: string;
  readonly installedPackages: readonly string[];
  /**
   * True when `installedPackages` is a real reading of a Mac's software. A Mac agent from
   * before Mac inventory sends an empty list it never read, and leaves this out: the control
   * plane then stores nothing for the Mac, so "never reported" stays distinct from "reported
   * nothing". Ignored for a cloud device, whose list is always a reading. Optional and
   * additive: an older control plane drops it.
   */
  readonly inventoryReported?: boolean;
  /**
   * The subset of `installedPackages` someone installed on purpose
   * (`apt-mark showmanual`; on a Mac, the apps, the casks and the formulae Homebrew
   * installed on request). Everything else was pulled in as a dependency.
   * Absent when the agent cannot tell (no apt, or an older agent): then every
   * installed package counts as possibly intended.
   */
  readonly manuallyInstalledPackages?: readonly string[];
  /**
   * Installed version per package, but only for packages the poll named as
   * allowed — not the whole inventory.
   *
   * Versions are needed for exactly one thing: telling whether a pinned
   * package is at the version it was pinned to. Only declared entries carry
   * pins, so the declared set is the whole set of rows a version could matter
   * for. Sending versions for all ~800 packages on the device instead would
   * be tens of KB every 30 seconds to answer a question about a handful.
   */
  readonly declaredPackageVersions?: Readonly<Record<string, string>>;
  /**
   * For the same allowed set: the newest version the device's package
   * repository offers (apt's "Candidate"), read from the lists the OS already
   * keeps. The agent never refreshes those lists for this. The control plane
   * compares it with the installed version to decide whether an *Ensure latest
   * version* package needs updating. Optional: an older agent omits it, and
   * its device simply gets no updates.
   */
  readonly availablePackageVersions?: Readonly<Record<string, string>>;
  readonly openPorts: readonly number[];
  readonly configState: ConfigState;
  /**
   * Bytes in use and provisioned on the persistent volume
   * (`DEVICE_PERSISTENT_VOLUME_PATH`), as the device itself measures them.
   *
   * The control plane cannot get this from the cloud: a provider reports a snapshot's
   * PROVISIONED size, never its stored bytes, which is why every snapshot in the fleet
   * reported an identical 64 GiB regardless of content. Optional because a device that
   * cannot measure it must still be able to report everything else.
   */
  readonly volumeUsage?: {
    /** The persistent volume — exactly what a "shallow" snapshot stores. */
    readonly persistent?: { readonly usedBytes: number; readonly totalBytes: number };
    /** The root filesystem — what a "full" snapshot adds on top. */
    readonly root?: { readonly usedBytes: number; readonly totalBytes: number };
  };
  /**
   * The security baseline label read from the device's own stamp file
   * (`HARDENING_STAMP_PATH`). Absent means the device carries none: it predates the
   * baseline, or its baseline failed. Never "none" on the wire; the export says that.
   */
  readonly hardeningBaseline?: string;
  /**
   * The device's security posture (`DevicePosture`). Optional and additive: an older agent
   * never sends it, and an older control plane ignores it, because the report schema drops
   * keys it does not know. The agent reads it at most every few minutes and sends the last
   * reading on every report. See `docs/agents.md`, "Posture".
   */
  readonly posture?: DevicePosture;
  /** Outcomes for actions collected since the last report. Absent when none ran. */
  readonly actionResults?: readonly PackageActionResult[];
  /**
   * Every apt source the agent found on the device. The control plane decides which
   * are allowed (Ubuntu's own, and the org's approved repositories) and flags the
   * rest as drift. Absent from an older agent, or where there is no apt.
   */
  readonly aptSources?: readonly AptSourceReport[];
  /**
   * Ids of the org's approved repositories the agent has in place
   * (`cloudable-<id>.sources` with its key). The control plane records each change.
   */
  readonly aptRepositories?: readonly string[];
  /**
   * The vulnerability scanner as installed on this device. Absent when none is. The
   * control plane compares it with what it last stored and records
   * `device.scanner_installed` when it changed; the agent never says "I installed it".
   */
  readonly scanner?: InstalledScanner;
  /**
   * The other scan tools on this device (cargo-auditable, vulnix), as found. Compared the
   * same way as `scanner`, each change recorded as `device.scanner_installed`.
   */
  readonly scanTools?: readonly InstalledScanTool[];
  /**
   * The result of a scan that finished since the last acknowledged report. Sent again on
   * the next report if this one is not acknowledged; `scanId` makes that safe.
   */
  readonly vulnerabilityScan?: VulnerabilityScanReport;
}

export interface AgentReportResponse {
  readonly acknowledged: true;
}

/**
 * The one message the optional `wake` websocket may carry (CP → agent).
 * No payload, and it cannot carry instructions — it only ever
 * means "poll now instead of waiting out the interval."
 */
export interface WakeMessage {
  readonly type: "pull_now";
}
