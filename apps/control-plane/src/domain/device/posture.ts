import * as crypto from "node:crypto";
import type { DevicePosture, DevicePostureView, PostureFact } from "@cloudable/contracts";
import type { DomainEvent } from "@cloudable/events";
import type * as schema from "@cloudable/schema";
import { events, type StoredDevicePosture, devices, physicalDevices } from "@cloudable/schema";
import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Effect } from "effect";
import { toEventRows } from "../../services/EventBus";
import { buildEvent } from "../build-event";

/**
 * Device posture on the control plane (decision D9). The agent reports facts; this file
 * stores them, records what changed, and adds what the platform guarantees. The agent never
 * records an event (invariant 12). See `docs/agents.md`, "Posture".
 */

type PostureValue = string | number | boolean | null;

/** The fields a change is recorded for. Not `pendingUpdates`: it moves daily and no check reads it. */
const RECORDED_FIELDS = [
  "osName",
  "osVersion",
  "diskEncrypted",
  "firewallEnabled",
  "pendingSecurityUpdates",
  "autoUpdatesEnabled",
  "sipEnabled",
  "gatekeeperEnabled",
  "screenLockEnabled",
  "serialNumber",
  "model",
  "kernelRelease",
] as const satisfies ReadonlyArray<keyof StoredDevicePosture>;

/**
 * What the report schema decoded, with every optional field present. The schema accepts a
 * missing field (a later agent may drop one) and this reads it as "could not read".
 */
export type ReportedPosture = { collectedAt: string; platform: "linux" | "darwin" } & {
  [K in Exclude<keyof DevicePosture, "collectedAt" | "platform">]?:
    | DevicePosture[K]
    | null
    | undefined;
};

export const normalisePosture = (reported: ReportedPosture): StoredDevicePosture => ({
  collectedAt: reported.collectedAt,
  platform: reported.platform,
  osName: reported.osName ?? null,
  osVersion: reported.osVersion ?? null,
  diskEncrypted: reported.diskEncrypted ?? null,
  firewallEnabled: reported.firewallEnabled ?? null,
  pendingUpdates: reported.pendingUpdates ?? null,
  pendingSecurityUpdates: reported.pendingSecurityUpdates ?? null,
  autoUpdatesEnabled: reported.autoUpdatesEnabled ?? null,
  sipEnabled: reported.sipEnabled ?? null,
  gatekeeperEnabled: reported.gatekeeperEnabled ?? null,
  screenLockEnabled: reported.screenLockEnabled ?? null,
  serialNumber: reported.serialNumber ?? null,
  model: reported.model ?? null,
  kernelRelease: reported.kernelRelease ?? null,
  appCopies:
    reported.appCopies?.map((app) => ({
      bundleId: app.bundleId,
      copies: app.copies.map((copy) => ({ path: copy.path, version: copy.version })),
    })) ?? null,
});

/**
 * `appCopies` as one value for `device.posture_changed`: the bundle ids with more than one
 * copy, sorted, joined with ", ". Empty when there are none, null when not read. So a change
 * is recorded when a duplicate appears or goes away, not when a copy's version moves.
 */
export const appCopiesSummary = (posture: StoredDevicePosture | null): string | null => {
  const appCopies = posture?.appCopies;
  if (appCopies == null) return null;
  return appCopies
    .map((app) => app.bundleId)
    .sort()
    .join(", ");
};

/** The recorded fields that differ, each `{ from, to }`. Empty when nothing did. */
export const postureChanges = (
  previous: StoredDevicePosture | null,
  next: StoredDevicePosture,
): Record<string, { from: PostureValue; to: PostureValue }> => {
  const changes: Record<string, { from: PostureValue; to: PostureValue }> = {};
  for (const field of RECORDED_FIELDS) {
    const from = previous?.[field] ?? null;
    const to = next[field] ?? null;
    if (from !== to) changes[field] = { from, to };
  }
  const fromCopies = appCopiesSummary(previous);
  const toCopies = appCopiesSummary(next);
  if (fromCopies !== toCopies) changes.appCopies = { from: fromCopies, to: toCopies };
  return changes;
};

/**
 * Since when security updates have been pending. Starts at the first report that shows
 * some, ends at the first that shows none. A report that could not count them keeps what
 * was there: not knowing is not the same as having installed them.
 */
export const nextSecurityUpdatesPendingSince = (
  previousSince: Date | null,
  pendingSecurityUpdates: number | null,
  now: Date,
): Date | null => {
  if (pendingSecurityUpdates === null) return previousSince;
  if (pendingSecurityUpdates === 0) return null;
  return previousSince ?? now;
};

/**
 * Stores a reported posture and records `device.posture_changed` when a recorded field
 * changed. One transaction with the device row locked, so two overlapping reports cannot
 * both record the same change. For a laptop it also keeps `physical_devices.model` and
 * `os_version` current, and fills `serial_number` the first time.
 */
export const recordReportedPosture = (
  db: PostgresJsDatabase<typeof schema>,
  input: { orgId: string; deviceId: string; reported: ReportedPosture; now: Date },
): Effect.Effect<{ changed: boolean }, Error> =>
  Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const { orgId, deviceId, now } = input;
        const next = normalisePosture(input.reported);
        const [row] = await tx
          .select({
            kind: devices.kind,
            posture: devices.posture,
            since: devices.securityUpdatesPendingSince,
          })
          .from(devices)
          .where(eq(devices.id, deviceId))
          .for("update");
        if (!row) return { changed: false };

        await tx
          .update(devices)
          .set({
            posture: next,
            postureReportedAt: now,
            securityUpdatesPendingSince: nextSecurityUpdatesPendingSince(
              row.since,
              next.pendingSecurityUpdates,
              now,
            ),
          })
          .where(eq(devices.id, deviceId));

        if (row.kind === "physical") {
          await tx
            .update(physicalDevices)
            .set({
              // The serial is set once, by the first report that carries one. The hardware
              // does not change under a device; a different serial later is a different
              // laptop on the same credential, and stays visible in the posture.
              ...(next.serialNumber !== null
                ? {
                    serialNumber: sql`COALESCE(${physicalDevices.serialNumber}, ${next.serialNumber})`,
                  }
                : {}),
              ...(next.model !== null ? { model: next.model } : {}),
              ...(next.osVersion !== null ? { osVersion: next.osVersion } : {}),
            })
            .where(eq(physicalDevices.deviceId, deviceId));
        }

        const changes = postureChanges(row.posture ?? null, next);
        if (Object.keys(changes).length === 0) return { changed: false };
        await tx.insert(events).values(
          toEventRows([
            buildEvent("device.posture_changed", {
              orgId,
              actorType: "agent",
              actorId: deviceId,
              deviceId,
              correlationId: crypto.randomUUID(),
              payload: { initial: row.posture === null, changes },
            }) as DomainEvent,
          ]),
        );
        return { changed: true };
      }),
    catch: (cause) => new Error(`recording the reported posture failed: ${String(cause)}`),
  });

/**
 * The posture as the API and the checks see it. Two facts can come from Azure itself when
 * the agent cannot show them:
 * - Disk encryption: Azure managed disks are always encrypted at rest (Storage Service
 *   Encryption), and Cloudable never opts out. Invisible from inside the VM.
 * - Firewall: the devices subnet's network security group denies all inbound
 *   (`infra/terraform`, `DenyAllInbound`). That is the host firewall's job on these devices;
 *   see `docs/hardening.md`, the `host-firewall` exception.
 * The agent's own reading wins when it says true. Docker and fake devices get no platform
 * facts: nothing guarantees them.
 */
export const effectivePosture = (device: {
  posture: StoredDevicePosture | null;
  postureReportedAt: Date | null;
  securityUpdatesPendingSince: Date | null;
  provider: string | null;
}): DevicePostureView => {
  const reported = device.posture;
  const platformFact = (agentValue: boolean | null | undefined): PostureFact => {
    if (agentValue === true) return { value: true, source: "agent" };
    if (device.provider === "azure") return { value: true, source: "azure_platform" };
    if (agentValue === false) return { value: false, source: "agent" };
    return { value: null, source: null };
  };
  return {
    reported,
    reportedAt: device.postureReportedAt?.toISOString() ?? null,
    diskEncrypted: platformFact(reported?.diskEncrypted),
    firewallEnabled: platformFact(reported?.firewallEnabled),
    securityUpdatesPendingSince: device.securityUpdatesPendingSince?.toISOString() ?? null,
  };
};

/** `effectivePosture` for a device as the API reads it (`DeviceView`). */
export const postureViewOf = (device: {
  posture: StoredDevicePosture | null;
  postureReportedAt: Date | null;
  securityUpdatesPendingSince: Date | null;
  cloud: { provider: string } | null;
}): DevicePostureView =>
  effectivePosture({
    posture: device.posture ?? null,
    postureReportedAt: device.postureReportedAt,
    securityUpdatesPendingSince: device.securityUpdatesPendingSince,
    provider: device.cloud?.provider ?? null,
  });

/**
 * A device as the API sends it: the stored `posture` column replaced by its view. Every
 * endpoint that returns a device goes through this, so the raw column never reaches the wire.
 */
export const withPostureView = <
  T extends {
    posture: StoredDevicePosture | null;
    postureReportedAt: Date | null;
    securityUpdatesPendingSince: Date | null;
    cloud: { provider: string } | null;
  },
>(
  device: T,
): Omit<T, "posture"> & { posture: DevicePostureView } => ({
  ...device,
  posture: postureViewOf(device),
});
