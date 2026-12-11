import { chainProfileIds, devicePackages, devices } from "@cloudable/schema";
import { and, eq, inArray, isNotNull, notInArray, or } from "drizzle-orm";
import { Effect } from "effect";
import { Db } from "../../db/layer";
import type { ComplianceCheck, ComplianceFinding } from "../../domain/compliance/types";
import {
  type DevicePackageRow,
  manifestForDeviceKind,
  resolveManifest,
} from "../../domain/device/manifest";
import { buildPackagesView, undeclaredFromView } from "../../domain/device/packages-view";
import { withBaseProfile } from "../../domain/profile/chain";
import { clearResolvedFindings, upsertFindingFirstSeen } from "../finding-store";

// Same set as active-owner.ts's ARCHIVED_STATES (not shared: two small
// literal arrays are cheaper to keep in sync than a cross-check-file
// import for something this stable).
const ARCHIVED_STATES: Array<"archived_restorable" | "archived_expired"> = [
  "archived_restorable",
  "archived_expired",
];

const stringArray = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : null;

/**
 * Check #3 — "No undeclared software".
 *
 * Computed from what the agent actually reports, which is new. It used to read
 * `device.drift_detected` events, and those had one live emitter: a
 * reconcile loop that compared the manifest against a provider call which
 * never returned real package data. On Azure it returned none at all, so the
 * check passed everywhere by construction. `device.drift_resolved` was never
 * emitted by anything, so a finding it did open could never close.
 *
 * Now: reported inventory, minus the image baseline, minus anything allowed,
 * minus what apt installed only as a dependency (when the agent reports which
 * packages were installed on purpose). Declaring `build-essential` must not
 * leave gcc, make and binutils reading as undeclared. Known limit: a dependency
 * left behind after its parent is removed is not flagged.
 * The same set the device's packages table shows with its toggle off, via the
 * same `buildPackagesView` — one definition of "undeclared", not two that can
 * drift apart.
 *
 * Subtracting the baseline is what makes this usable rather than noise. A real
 * Ubuntu server image is several hundred packages; without that subtraction
 * every device reports several hundred findings on its first check-in and the
 * check means nothing.
 *
 * A device that has never reported produces no finding. It has told us
 * nothing, and "no evidence of undeclared software" is not the same claim as
 * "we looked and there is none" — the "devices are reporting" check is what
 * catches a device that has gone quiet.
 *
 * `detailKey` is the device id — one finding per device, matching check #2.
 *
 * Macs too. A Mac reports its apps and Homebrew packages (`mac:`, `brew:`), and is judged
 * against the entries that apply to a Mac (`manifestForDeviceKind`): a Linux-only manifest
 * does not apply to it, and its apps never count against a cloud device. A Mac has no image
 * baseline; Apple's own apps are its baseline instead, and Homebrew dependencies count the
 * way apt's do. A Mac whose agent predates inventory has reported nothing, so it counts
 * towards neither applicability nor findings.
 */
export const noUndeclaredSoftwareCheck: ComplianceCheck = {
  id: "no-undeclared-software",
  label: "No undeclared software",
  // Drift from the declared manifest matters, but is a divergence to
  // investigate, not by itself proof of active harm — medium.
  severity: "medium",
  controlRefs: ["asset-management"],

  // Not applicable to an org with no live devices — nothing to have
  // undeclared software on. A Mac counts once it has reported its inventory.
  appliesTo: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const rows = yield* Effect.tryPromise(() =>
        db
          .select({ id: devices.id })
          .from(devices)
          .where(
            and(
              eq(devices.orgId, orgId),
              or(
                eq(devices.kind, "cloud"),
                and(eq(devices.kind, "physical"), isNotNull(devices.installedPackages)),
              ),
              notInArray(devices.state, ARCHIVED_STATES),
            ),
          )
          .limit(1),
      ).pipe(Effect.orDie);
      return rows.length > 0;
    }),

  evaluate: ({ orgId }) =>
    Effect.gen(function* () {
      const db = yield* Db;

      const liveDevices = yield* Effect.orDie(
        Effect.tryPromise(() =>
          db
            .select()
            .from(devices)
            .where(and(eq(devices.orgId, orgId), notInArray(devices.state, ARCHIVED_STATES))),
        ),
      );

      const findings: ComplianceFinding[] = [];
      const openDeviceIds: string[] = [];

      for (const device of liveDevices) {
        const installedPackages = stringArray(device.installedPackages);
        // Never reported. Nothing to say about software on a device that has
        // not spoken to us — that silence is check #4's business, not this one's.
        if (installedPackages === null) continue;

        const chain = yield* Effect.orDie(
          Effect.tryPromise(() =>
            withBaseProfile(db, {
              orgId: device.orgId,
              profileId: device.profileId,
              deviceId: device.id,
            }),
          ),
        );
        const profileIds = chainProfileIds(chain);
        const manifestRows = yield* Effect.orDie(
          Effect.tryPromise(() =>
            db
              .select()
              .from(devicePackages)
              .where(
                or(
                  and(
                    eq(devicePackages.scopeType, "org"),
                    eq(devicePackages.scopeId, device.orgId),
                  ),
                  and(
                    eq(devicePackages.scopeType, "device"),
                    eq(devicePackages.scopeId, device.id),
                  ),
                  // The device's profile, and the base it extends, declare packages too.
                  // Without their rows, a package either allows would read as undeclared.
                  ...(profileIds.length > 0
                    ? [
                        and(
                          eq(devicePackages.scopeType, "profile"),
                          inArray(devicePackages.scopeId, profileIds),
                        ),
                      ]
                    : []),
                ),
              ),
          ),
        );

        const manifest = manifestForDeviceKind(
          resolveManifest(manifestRows as DevicePackageRow[], chain),
          device.kind,
        );

        const undeclaredPackages = undeclaredFromView(
          buildPackagesView({
            manifest,
            installedPackages,
            baselinePackages: stringArray(device.baselinePackages),
            manuallyInstalledPackages: stringArray(device.manuallyInstalledPackages),
          }),
        );

        if (undeclaredPackages.length === 0) continue;

        openDeviceIds.push(device.id);
        const firstSeenAt = yield* upsertFindingFirstSeen({
          checkId: "no-undeclared-software",
          orgId,
          deviceId: device.id,
          detailKey: device.id,
        }).pipe(Effect.orDie);

        findings.push({
          checkId: "no-undeclared-software",
          orgId,
          deviceId: device.id,
          firstSeenAt,
          detail: { undeclaredPackages },
        });
      }

      // Anything previously open that is not open now has resolved — the
      // package was removed, allowed, or the device was archived. Unlike the
      // event-based version, this can actually close: it re-derives the answer
      // from current state every run rather than waiting for a resolution
      // event that nothing ever emitted.
      yield* clearResolvedFindings("no-undeclared-software", orgId, openDeviceIds).pipe(
        Effect.orDie,
      );

      return findings;
    }),
};
