import { Effect, Layer } from "effect";
import { Db } from "../../db/layer";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import { archiveDevice } from "../archive/archive";
import { archivePhysicalDevice } from "../device/physical-lifecycle";
import { type DeviceArchiver, DeviceArchiverTag } from "./DeviceArchiver";

/**
 * Default `DeviceArchiver` — delegates to unit 15's real
 * `domain/archive/archive.ts`'s `archiveDevice`, resolving `Db`/`EventBus`/
 * `ProvisioningServiceTag` once at layer construction so the port itself
 * carries no further requirements. Used by the running server.
 */
export const DefaultDeviceArchiverLive = Layer.effect(
  DeviceArchiverTag,
  Effect.gen(function* () {
    const db = yield* Db;
    const eventBus = yield* EventBus;
    const provisioning = yield* ProvisioningServiceTag;

    const archive: DeviceArchiver["archive"] = (deviceId, approvalId) =>
      archiveDevice(deviceId, approvalId).pipe(
        Effect.provideService(Db, db),
        Effect.provideService(EventBus, eventBus),
        Effect.provideService(ProvisioningServiceTag, provisioning),
      );

    const archivePhysical: DeviceArchiver["archivePhysical"] = (input) =>
      archivePhysicalDevice({
        deviceId: input.deviceId,
        orgId: input.orgId,
        actorPersonId: input.actor.actorId,
        actor: input.actor,
        trigger: "offboarding",
        correlationId: input.approvalId,
      }).pipe(Effect.asVoid, Effect.provideService(Db, db));

    return { archive, archivePhysical } satisfies DeviceArchiver;
  }),
);
