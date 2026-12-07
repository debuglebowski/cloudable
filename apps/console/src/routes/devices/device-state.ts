import type { DeviceState } from "@/api/devices";
import type { BadgeProps } from "@/components/ui/badge";

/**
 * The device model has six states; the console's badge vocabulary only has three
 * semantic buckets (`ok` / `drift` / `stale`), so mapping six down to three is this
 * component's call:
 *   running              -> ok         healthy, in service
 *   error                -> drift      needs attention — same visual weight as open drift
 *   provisioning         -> stale      not yet verified/settled
 *   archived_restorable  -> stale      inactive, still recoverable
 *   archived_expired     -> stale      inactive, retention window over
 *   stopped              -> secondary  deliberately idle, not a fault — neither "ok" nor
 *                                      "drift" nor "stale" in the compliance sense, so it
 *                                      gets a bare shadcn variant instead of one of those three
 */
export const DEVICE_STATE_BADGE_VARIANT: Record<DeviceState, BadgeProps["variant"]> = {
  running: "ok",
  error: "drift",
  provisioning: "stale",
  archived_restorable: "stale",
  archived_expired: "stale",
  stopped: "secondary",
};

export const DEVICE_STATE_LABEL: Record<DeviceState, string> = {
  running: "Running",
  error: "Error",
  provisioning: "Provisioning",
  archived_restorable: "Archived (restorable)",
  archived_expired: "Archived (expired)",
  stopped: "Stopped",
};

/**
 * Devices page shows archived rows behind a filter rather than hiding them entirely
 * (docs/frontend.md — Archive owns retention, but the row itself still lives here).
 */
export const ARCHIVED_DEVICE_STATES: ReadonlySet<DeviceState> = new Set([
  "archived_restorable",
  "archived_expired",
]);
