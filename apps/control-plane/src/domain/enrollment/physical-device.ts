// ---------------------------------------------------------------------------
// Adding a Mac (Mac plan, section 2; decision D5). The owner or an admin adds a physical device
// for a person. One transaction writes the device, its `physical_devices` row, a single-use
// enroll token and their events. The person then runs the returned command on the Mac.
//
// The device waits in `provisioning` until its agent first checks in
// (`DeviceDirectory.markVerified`). Serial, model and OS version come with the first posture
// report (`domain/device/posture.ts`). Nothing here ever changes the Mac.
//
// The caller has already checked who may add for whom: a member for themselves, an admin for
// any person in the org.
// ---------------------------------------------------------------------------
import type { CreateEnrollTokenResponse } from "@cloudable/contracts";
import { events, devices, people, physicalDevices } from "@cloudable/schema";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import { config } from "../../config";
import { Db } from "../../db/layer";
import { toEventRows } from "../../services/EventBus";
import { buildEvent } from "../build-event";
import { generateDefaultDeviceName } from "../device/default-name";
import { InvalidDeviceRequestError } from "../device/errors";
import {
  enrollCommandFor,
  insertEnrollToken,
  macPackageEnrollmentFor,
  toTokenView,
} from "./enrollment";

/** The platforms a physical device can be. Apple Silicon Macs only (decision D7). */
export type PhysicalPlatform = "darwin";

export interface AddPhysicalDeviceInput {
  readonly orgId: string;
  /** Who added it: the owner themselves, or an admin. */
  readonly actorPersonId: string;
  readonly ownerPersonId: string;
  /** Blank or absent picks a generated name, as for a cloud device. */
  readonly name?: string | undefined;
  readonly platform: PhysicalPlatform;
  readonly now?: Date;
}

export interface AddPhysicalDeviceResult extends CreateEnrollTokenResponse {
  readonly deviceId: string;
}

const MAX_NAME_LENGTH = 100;
const MAX_NAME_ATTEMPTS = 5;

const invalid = (message: string) =>
  new InvalidDeviceRequestError({
    error: { code: "invalid_device_request", message, requestId: ulid() },
  });

const dbTry = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new Error(`${what}: ${String(cause)}`) }).pipe(
    Effect.orDie,
  );

export const addPhysicalDevice = (
  input: AddPhysicalDeviceInput,
): Effect.Effect<AddPhysicalDeviceResult, InvalidDeviceRequestError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = input.now ?? new Date();

    // The owner is a real, active person of this org (invariant 3). Unlike a cloud device,
    // a person may hold a Mac and a cloud device, or more than one Mac.
    const [owner] = yield* dbTry("reading owner", () =>
      db
        .select({ orgId: people.orgId, active: people.active })
        .from(people)
        .where(eq(people.id, input.ownerPersonId))
        .limit(1),
    );
    if (!owner || owner.orgId !== input.orgId) {
      return yield* Effect.fail(invalid("the owner must be a person in this org"));
    }
    if (!owner.active) {
      return yield* Effect.fail(
        invalid("the owner is deactivated; a device needs an active owner"),
      );
    }

    const trimmed = input.name?.trim() ?? "";
    if (trimmed.length > MAX_NAME_LENGTH) {
      return yield* Effect.fail(invalid(`the name is longer than ${MAX_NAME_LENGTH} characters`));
    }
    const name = trimmed.length > 0 ? trimmed : yield* uniqueDefaultName(input.orgId);

    const { device, token, row } = yield* dbTry("adding physical device", () =>
      db.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(devices)
          .values({
            orgId: input.orgId,
            ownerPersonId: input.ownerPersonId,
            name,
            kind: "physical",
            state: "provisioning",
            createdAt: now,
          })
          .returning({ id: devices.id });
        if (!inserted) throw new Error("device insert returned no row");
        await tx.insert(physicalDevices).values({
          deviceId: inserted.id,
          enrolledByPersonId: input.actorPersonId,
        });

        const correlationId = ulid();
        const recorded = { orgId: input.orgId, deviceId: inserted.id, correlationId } as const;
        const actor = { actorType: "person", actorId: input.actorPersonId } as const;
        await tx.insert(events).values(
          toEventRows([
            buildEvent("device.physical_created", {
              ...recorded,
              ...actor,
              payload: { name, platform: input.platform },
            }),
            buildEvent("device.owner_assigned", {
              ...recorded,
              ...actor,
              payload: { personId: input.ownerPersonId, previousPersonId: null },
            }),
          ]),
        );
        const enroll = await insertEnrollToken(tx, {
          orgId: input.orgId,
          deviceId: inserted.id,
          personId: input.actorPersonId,
          now,
          correlationId,
        });
        return { device: inserted, ...enroll };
      }),
    );

    return {
      deviceId: device.id,
      enrollToken: toTokenView(row, now),
      token,
      command: enrollCommandFor(config.controlPlaneBaseUrl, token, "physical"),
      macPackage: macPackageEnrollmentFor(config.controlPlaneBaseUrl, token),
    };
  });

/** A generated name no other device in the org has. Same generator as a cloud device. */
const uniqueDefaultName = (orgId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
      const candidate = generateDefaultDeviceName();
      const taken = yield* dbTry("checking device name", () =>
        db
          .select({ id: devices.id })
          .from(devices)
          .where(and(eq(devices.orgId, orgId), eq(devices.name, candidate)))
          .limit(1),
      );
      if (taken.length === 0) return candidate;
    }
    return `${generateDefaultDeviceName()}-${ulid().toLowerCase().slice(-6)}`;
  });
