import type { Device, DeviceKind, DeviceState } from "@/api/devices";
import {
  type DeviceAction,
  type RoleSubject,
  canActOnDevice,
  deviceActionAppliesTo,
} from "@cloudable/contracts";
import { ARCHIVED_DEVICE_STATES, DEVICE_STATE_LABEL } from "./device-state";

/** The short name of a kind, for the badge next to a device's name. */
export const DEVICE_KIND_LABEL: Record<DeviceKind, string> = {
  cloud: "Cloud",
  physical: "Mac",
};

/**
 * A device's state in words. A Mac is never built by Cloudable: it sits in `provisioning` until
 * its agent first checks in, and its archive keeps no snapshot, so there is nothing to restore.
 */
export function deviceStateLabel(state: DeviceState, kind: DeviceKind): string {
  if (kind === "physical") {
    if (state === "provisioning") return "Waiting for first check-in";
    if (ARCHIVED_DEVICE_STATES.has(state)) return "Archived";
  }
  return DEVICE_STATE_LABEL[state];
}

/**
 * Whether this person may take this action on this device, and the action applies to its kind.
 * The control plane refuses the same pairs (403 for the role, 422 for the kind); the console
 * only hides what would be refused.
 */
export function canDo(
  subject: RoleSubject | null | undefined,
  device: Pick<Device, "ownerPersonId" | "kind"> | null | undefined,
  action: DeviceAction,
): boolean {
  if (!subject || !device) return false;
  return deviceActionAppliesTo(action, device.kind) && canActOnDevice(subject, device, action);
}

export type DeviceDetailTab =
  | "properties"
  | "manifest"
  | "compliance"
  | "vulnerabilities"
  | "sessions"
  | "snapshots"
  | "activity";

/**
 * The tabs a device page shows. A Mac has no live sessions and no snapshots. It keeps its
 * packages (Cloudable installs only Homebrew packages on a Mac), its vulnerabilities (Homebrew
 * formulae, from `brew vulns`), plus the admin's compliance and activity tabs.
 */
export function visibleDetailTabs(kind: DeviceKind, isAdmin: boolean): DeviceDetailTab[] {
  const tabs: DeviceDetailTab[] =
    kind === "physical"
      ? ["properties", "manifest", "compliance", "vulnerabilities", "activity"]
      : [
          "properties",
          "manifest",
          "compliance",
          "vulnerabilities",
          "sessions",
          "snapshots",
          "activity",
        ];
  return isAdmin ? tabs : tabs.filter((t) => t !== "compliance" && t !== "activity");
}

type LostDevice = Pick<Device, "ownerPersonId" | "kind" | "state" | "physical">;

/** True when the device is a Mac that has been reported lost and not found since. */
export function isLost(device: Pick<Device, "physical">): boolean {
  return device.physical?.lostAt != null;
}

/** Report lost: the owner or an admin, on a Mac that is neither lost nor archived. */
export function canReportLost(
  subject: RoleSubject | null | undefined,
  device: LostDevice,
): boolean {
  return (
    canDo(subject, device, "reportLost") &&
    !isLost(device) &&
    !ARCHIVED_DEVICE_STATES.has(device.state)
  );
}

/** Mark found: the owner or an admin, on a Mac that is lost. */
export function canMarkFound(subject: RoleSubject | null | undefined, device: LostDevice): boolean {
  return canDo(subject, device, "reportLost") && isLost(device);
}
