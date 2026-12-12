import { certificates, cloudDevices, devices, people } from "@cloudable/schema";
import { and, eq, isNull, notInArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Db } from "../../db/layer";
import { type OffboardingRepo, OffboardingRepoError, OffboardingRepoTag } from "./OffboardingRepo";

/** Real, Drizzle/Postgres-backed `OffboardingRepo`. Used by the running server. */
export const DrizzleOffboardingRepoLive = Layer.effect(
  OffboardingRepoTag,
  Effect.gen(function* () {
    const db = yield* Db;

    const findPerson: OffboardingRepo["findPerson"] = (personId) =>
      Effect.tryPromise({
        try: async () => {
          const [row] = await db
            .select({ id: people.id, orgId: people.orgId, deactivatedAt: people.deactivatedAt })
            .from(people)
            .where(eq(people.id, personId))
            .limit(1);
          return row ?? null;
        },
        catch: (cause) => new OffboardingRepoError({ reason: "db_error", cause }),
      });

    const findOwnedDevices: OffboardingRepo["findOwnedDevices"] = (personId) =>
      Effect.tryPromise({
        try: async () => {
          const rows = await db
            .select({
              id: devices.id,
              name: devices.name,
              kind: devices.kind,
              provider: cloudDevices.provider,
              externalResourceId: cloudDevices.externalResourceId,
            })
            .from(devices)
            // Every kind. A cloud device is stopped and archived with a final snapshot; a Mac
            // is archived and its credentials revoked (`offboardPerson.ts`).
            .leftJoin(cloudDevices, eq(cloudDevices.deviceId, devices.id))
            .where(
              and(
                eq(devices.ownerPersonId, personId),
                // Defensive: a device already archived (by any path) but whose
                // owner was never cleared should not be re-stopped/re-archived
                // by a subsequent offboarding call for the same person.
                notInArray(devices.state, ["archived_restorable", "archived_expired"]),
              ),
            );
          return rows;
        },
        catch: (cause) => new OffboardingRepoError({ reason: "db_error", cause }),
      });

    const findLiveCertificateIds: OffboardingRepo["findLiveCertificateIds"] = (personId) =>
      Effect.tryPromise({
        try: async () => {
          const rows = await db
            .select({ id: certificates.id })
            .from(certificates)
            .where(and(eq(certificates.personId, personId), isNull(certificates.revokedAt)));
          return rows.map((r) => r.id);
        },
        catch: (cause) => new OffboardingRepoError({ reason: "db_error", cause }),
      });

    const markDeviceStopped: OffboardingRepo["markDeviceStopped"] = (deviceId) =>
      Effect.tryPromise({
        try: () => db.update(devices).set({ state: "stopped" }).where(eq(devices.id, deviceId)),
        catch: (cause) => new OffboardingRepoError({ reason: "db_error", cause }),
      }).pipe(Effect.asVoid);

    const clearDeviceOwner: OffboardingRepo["clearDeviceOwner"] = (deviceId) =>
      Effect.tryPromise({
        try: () => db.update(devices).set({ ownerPersonId: null }).where(eq(devices.id, deviceId)),
        catch: (cause) => new OffboardingRepoError({ reason: "db_error", cause }),
      }).pipe(Effect.asVoid);

    return {
      findPerson,
      findOwnedDevices,
      findLiveCertificateIds,
      markDeviceStopped,
      clearDeviceOwner,
    } satisfies OffboardingRepo;
  }),
);
