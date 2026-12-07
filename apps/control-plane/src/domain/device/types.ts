/**
 * Mirrors the `state` enum on the `devices` table in `packages/schema`.
 * Kept as its own literal union here (rather than imported from the schema
 * package) so this domain module — which is meant to be pure and
 * dependency-free per `deriveEvents`'s doc comment — doesn't need a
 * dependency on Drizzle's inferred column types.
 */
export type DeviceState =
  | "provisioning"
  | "running"
  | "stopped"
  | "archived_restorable"
  | "archived_expired"
  | "error";

/**
 * The fields of device state that `deriveEvents` (see `./events.ts`) diffs
 * report-over-report. Shared between what the control plane last persisted
 * (`DeviceLastKnownState`) and what the agent has just reported
 * (`DeviceReportedState`) — it's the same shape on both sides of the diff.
 */
interface DeviceStateSnapshot {
  state: DeviceState;
  /**
   * A digest of the installed-package list. The agent computes this by
   * hashing its own package inventory and reports the digest; this unit
   * never inspects packages itself, it only ever compares hashes for
   * equality (a change here means *some* package changed, without needing
   * to know which).
   */
  packagesHash: string;
  /**
   * Packages present on the device but absent from its declared manifest.
   * Reconcile only ever surfaces these, never installs anything,
   * and drift is flagged, never auto-corrected — this list is the flag.
   */
  undeclaredPackages: string[];
  /** The cloud provider's resource id for the device, once provisioned. Mirrors `devices.externalResourceId`. Null before provisioning completes. */
  externalResourceId: string | null;
  /**
   * Which access methods the agent found an actually-running
   * process for as of this report — the "config state" half of "installed
   * packages and config state", alongside `packagesHash`.
   * Order-independent: `deriveEvents` compares this as a set, the same way
   * it compares `undeclaredPackages`, not by array order.
   */
  runningAccessMethods: string[];
}

/**
 * The control plane's persisted view of a device's state as of its last
 * report. Passing `undefined` (not a value of this type) to `deriveEvents`
 * is how a caller says "this device has never reported before".
 */
export type DeviceLastKnownState = DeviceStateSnapshot;

/**
 * What the agent has just reported.
 *
 * Carries `agentVersion` in addition to the fields shared with
 * `DeviceLastKnownState` — needed for `device.first_seen`'s payload
 * (`{ agentVersion: string }`, see `packages/events`). The agent already
 * reports its version as part of "installed packages and config state",
 * so it rides along on every report rather than requiring a
 * separate attest-time field.
 */
export interface DeviceReportedState extends DeviceStateSnapshot {
  agentVersion: string;
}
