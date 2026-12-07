import type { DeviceStatus } from "../services/ProvisioningService";

/**
 * What this pass needs to know about a device to re-observe it.
 *
 * No package manifest here any more. This loop used to carry desired state and
 * diff it against what the provider reported, which is where drift detection
 * lived; packages are now permission plus explicit per-package actions, so the
 * only question left is "what state is this device actually in".
 */
export interface DesiredDeviceState {
  deviceId: string;
  orgId: string;
  provider: "azure" | "docker" | "fake";
  region: string | null;
  sizeSku: string;
  /**
   * Whether the device should exist right now. There is no "deleted"
   * state — devices are archived, never deleted.
   */
  lifecycle: "live" | "archived";
}

/** What `refreshDeviceStatus` did, and what it observed while doing it. */
export type RefreshAction =
  | { kind: "created"; status: DeviceStatus }
  | { kind: "archived"; status: DeviceStatus }
  | { kind: "already_archived"; status: DeviceStatus }
  | { kind: "observed"; status: DeviceStatus };

export interface RefreshDeviceResult {
  deviceId: string;
  action: RefreshAction;
}
