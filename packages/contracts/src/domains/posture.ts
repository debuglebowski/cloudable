/**
 * Device posture: the security facts an agent reads on its own device (decision D9).
 * One shape for every OS, so the same compliance checks work for a cloud VM and a Mac.
 *
 * Every field but `collectedAt` and `platform` is nullable. Null means the agent could not
 * read it, never "off". A Linux agent sends null for the Mac-only fields.
 *
 * Read-only. The agent reports what it sees; the control plane stores it, records changes
 * as events and runs checks on it (invariant 12). Nothing on the device changes because of
 * it. See `docs/agents.md`, "Posture".
 */

/** Which OS family filled the posture. Decides which Mac-only checks apply. */
export type PosturePlatform = "linux" | "darwin";

export interface DevicePosture {
  /** ISO 8601. When the agent read these facts. Pending updates may be older; see below. */
  readonly collectedAt: string;
  readonly platform: PosturePlatform;
  /** "Ubuntu", "macOS". */
  readonly osName: string | null;
  /** "24.04", "15.1.1". */
  readonly osVersion: string | null;
  /**
   * Whether the system disk is encrypted, as the device can see it (FileVault on a Mac).
   * A Linux agent sends null: Azure platform encryption is invisible from inside the VM.
   * The control plane fills that in for Azure devices; see `DevicePostureView`.
   */
  readonly diskEncrypted: boolean | null;
  /** A host firewall that blocks inbound traffic is on. */
  readonly firewallEnabled: boolean | null;
  /**
   * OS updates the device knows about and has not installed. Read from the package lists the
   * OS already keeps, at most every few hours. The agent never refreshes them for this.
   */
  readonly pendingUpdates: number | null;
  /** The part of `pendingUpdates` that are security updates. */
  readonly pendingSecurityUpdates: number | null;
  /** The OS installs security updates by itself. */
  readonly autoUpdatesEnabled: boolean | null;
  // --- Mac only. A Linux agent sends null. ---
  /** System Integrity Protection. */
  readonly sipEnabled: boolean | null;
  readonly gatekeeperEnabled: boolean | null;
  /** A password is asked for after sleep or the screen saver. */
  readonly screenLockEnabled: boolean | null;
  readonly serialNumber: string | null;
  readonly model: string | null;
  /**
   * The running kernel, `uname -r` (`7.0.0-1020-azure`). Linux only; a Mac sends null.
   * Optional: an older agent never sends it, and a posture stored before it lacks it. The
   * vulnerability check reads it to tell a kernel that is installed but not running.
   */
  readonly kernelRelease?: string | null;
  /**
   * Mac only. The apps found more than once under `/Applications`: each bundle id with two or
   * more copies, and each copy's path and version. Empty when every app is there once.
   * Optional: null or absent means not read. An older agent never sends it, a Linux agent
   * sends nothing, and a posture stored before it lacks it. Bounded by the limits below.
   * Read with the software inventory, so at most hourly. See `docs/agents.md`, "Software
   * inventory".
   */
  readonly appCopies?: readonly AppCopies[] | null;
}

/** One copy of a Mac app. */
export interface AppCopy {
  /** Where it is: `/Applications/iTerm Rosetta.app`. */
  readonly path: string;
  /** `CFBundleShortVersionString`. Null when the app does not say. */
  readonly version: string | null;
}

/** A bundle id found at two or more paths. */
export interface AppCopies {
  readonly bundleId: string;
  readonly copies: readonly AppCopy[];
}

/** At most this many bundle ids in `appCopies`. More are left out. */
export const APP_COPIES_MAX = 50;
/** At most this many copies of one bundle id. More are left out. */
export const APP_COPIES_PER_APP_MAX = 5;
/** A bundle id, as the `mac:<bundle id>` package name allows (160 less the prefix). */
export const APP_BUNDLE_ID_MAX = 156;
export const APP_COPY_PATH_MAX = 512;
export const APP_COPY_VERSION_MAX = 64;

/** Whether a string holds a control character (below a space, or DEL). */
export const hasControlCharacter = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** The posture fields that hold a boolean. */
export const POSTURE_BOOLEAN_FIELDS = [
  "diskEncrypted",
  "firewallEnabled",
  "autoUpdatesEnabled",
  "sipEnabled",
  "gatekeeperEnabled",
  "screenLockEnabled",
] as const;

/** The posture fields that hold a string. Each at most `POSTURE_STRING_MAX` characters. */
export const POSTURE_STRING_FIELDS = [
  "osName",
  "osVersion",
  "serialNumber",
  "model",
  "kernelRelease",
] as const;

/** The posture fields that hold a count. */
export const POSTURE_COUNT_FIELDS = ["pendingUpdates", "pendingSecurityUpdates"] as const;

export const POSTURE_STRING_MAX = 128;
/** No device has this many pending updates. A larger count is a misreport. */
export const POSTURE_COUNT_MAX = 100_000;

/**
 * Where an effective posture fact came from.
 * - `agent`: the device's own agent read it.
 * - `azure_platform`: Azure guarantees it for every Azure device Cloudable builds. Disk
 *   encryption: managed disks are always encrypted at rest. Firewall: the devices subnet's
 *   network security group denies all inbound (`docs/hardening.md`, `host-firewall`).
 */
export type PostureSource = "agent" | "azure_platform";

export interface PostureFact {
  readonly value: boolean | null;
  readonly source: PostureSource | null;
}

/**
 * A device's posture as the API and the checks see it: what the agent last reported, plus
 * the two facts the control plane can fill in from the platform.
 */
export interface DevicePostureView {
  /** The agent's last posture. Null until an agent that reports posture checks in. */
  readonly reported: DevicePosture | null;
  /** ISO 8601. When the control plane last received a posture. */
  readonly reportedAt: string | null;
  readonly diskEncrypted: PostureFact;
  readonly firewallEnabled: PostureFact;
  /**
   * ISO 8601. Since when the device has had at least one pending security update, as seen in
   * its reports. Null when it has none, or has never said. The "OS patched" check reads it.
   */
  readonly securityUpdatesPendingSince: string | null;
}
