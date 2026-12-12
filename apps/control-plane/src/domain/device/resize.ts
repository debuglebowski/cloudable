// ---------------------------------------------------------------------------
// Changing a device's size (CLAUDE.md invariant 10: a device changes only through a
// recorded action a person asked for).
//
// The owner or an admin asks. A `device_resize` approval decides (mode on the
// Organisation page, default one approver): a bigger size costs money every hour, so it is
// a decision, not a click. Once granted, the provider deallocates the VM, sets the new
// size and starts it again. Disks, identity and network stay. The outcome is recorded as
// `device.resized` or `device.resize_failed`.
//
// The resize itself takes minutes, so it runs in the background after the approval; the
// person who approved does not wait on it.
// ---------------------------------------------------------------------------
import type { DeviceEvent } from "@cloudable/events";
import { cloudDevices, devices, profiles } from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { type ApprovalResult, ApprovalService } from "../../services/ApprovalService";
import { getCatalogEntry } from "../../services/CloudCatalogService";
import { EventBus } from "../../services/EventBus";
import { ProvisioningServiceTag } from "../../services/ProvisioningService";
import { UBUNTU_IMAGES } from "../../services/ProvisioningService.azure";
import { requesterActor } from "../../services/approval-requester";
import { resolveCreationFields } from "../profile/creation-fields";
import { cloudDeviceColumns, cloudDeviceJoin } from "./cloud-device";

export class ResizeRefusedError extends Schema.TaggedError<ResizeRefusedError>()(
  "ResizeRefusedError",
  {
    code: Schema.Literal(
      "device_not_found",
      "device_archived",
      "same_size",
      "size_fixed_by_profile",
      "unknown_size",
      "incompatible_size",
      "provider_cannot_resize",
      "reason_required",
    ),
    message: Schema.String,
  },
) {}

const refuse = (code: ResizeRefusedError["code"], message: string) =>
  Effect.fail(new ResizeRefusedError({ code, message }));

const Payload = Schema.Struct({ fromSize: Schema.String, toSize: Schema.String });
const decodePayload = Schema.decodeUnknownOption(Payload);

const dbTry = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new Error(`${message}: ${String(cause)}`) });

/**
 * Asks for a new size. Checked before anyone is asked, so an approver never approves a
 * size the device cannot take. Applies at once when the org's `device_resize` mode is
 * `none`.
 */
export const requestDeviceResize = (input: {
  deviceId: string;
  orgId: string;
  personId: string;
  sizeSku: string;
  reason: string;
}) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry("reading device", () =>
      db
        .select(cloudDeviceColumns)
        .from(devices)
        .innerJoin(cloudDevices, cloudDeviceJoin)
        .where(eq(devices.id, input.deviceId))
        .limit(1),
    ).pipe(Effect.orDie);
    const device = rows[0];
    if (!device || device.orgId !== input.orgId) {
      return yield* refuse("device_not_found", "no such device in this org");
    }
    if (device.state === "archived_restorable" || device.state === "archived_expired") {
      return yield* refuse("device_archived", "an archived device cannot be resized");
    }
    const sizeSku = input.sizeSku.trim();
    if (sizeSku === device.sizeSku) {
      return yield* refuse("same_size", `the device is already ${sizeSku}`);
    }
    if (!input.reason.trim()) {
      return yield* refuse("reason_required", "say why, for the approver");
    }
    if (device.provider === "docker") {
      return yield* refuse("provider_cannot_resize", "a local Docker device has no size to change");
    }
    if (device.profileId) {
      const profileId = device.profileId;
      const [profile] = yield* dbTry("reading profile", () =>
        db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1),
      ).pipe(Effect.orDie);
      const baseId = profile?.baseProfileId;
      const [base] = baseId
        ? yield* dbTry("reading base profile", () =>
            db.select().from(profiles).where(eq(profiles.id, baseId)).limit(1),
          ).pipe(Effect.orDie)
        : [];
      // Only a locked size binds the device, whether the profile or its base locks it. An
      // unlocked one was a starting value.
      const size = profile ? resolveCreationFields(profile, base).sizeSku : null;
      if (size?.locked && size.value !== null && size.value !== sizeSku) {
        const lockedBy = size.fromProfileId === base?.id ? base : profile;
        return yield* refuse(
          "size_fixed_by_profile",
          `profile "${lockedBy?.name}" locks the size at ${size.value}`,
        );
      }
    }
    if (device.provider === "azure") {
      const entry = yield* getCatalogEntry("azure", "sku", sizeSku).pipe(Effect.orDie);
      if (!entry) return yield* refuse("unknown_size", `size "${sizeSku}" is not in the catalog`);
      const image = UBUNTU_IMAGES[device.image];
      if (image && entry.architecture && entry.architecture !== image.architecture) {
        return yield* refuse(
          "incompatible_size",
          `size "${sizeSku}" (${entry.architecture}) cannot run image "${device.image}" (${image.architecture})`,
        );
      }
    }

    const approvalService = yield* ApprovalService;
    const approval = yield* approvalService
      .request({
        orgId: input.orgId,
        actionType: "device_resize",
        requestedByPersonId: input.personId,
        targetDeviceId: device.id,
        reason: input.reason,
        payload: { fromSize: device.sizeSku, toSize: sizeSku },
      })
      .pipe(Effect.orDie);
    if (approval.status === "approved") yield* applyApprovedResize(approval);
    return { approvalId: approval.id, status: approval.status };
  });

/**
 * Carries out a granted resize, in the background: deallocate, resize and start take
 * minutes. Called once per approval by `domain/approvals/carry-out.ts`, or straight away
 * when the mode is `none`. Never fails its caller; the outcome is recorded either way.
 */
export const applyApprovedResize = (
  approval: ApprovalResult,
): Effect.Effect<void, never, Db | EventBus | ProvisioningServiceTag> =>
  Effect.gen(function* () {
    const decoded = decodePayload(approval.payload);
    if (decoded._tag === "None" || approval.targetDeviceId === null) {
      return yield* Effect.logError(`approval ${approval.id}: device_resize payload unreadable`);
    }
    yield* Effect.forkDaemon(
      runResize(approval, approval.targetDeviceId, decoded.value.fromSize, decoded.value.toSize),
    );
  });

const runResize = (approval: ApprovalResult, deviceId: string, fromSize: string, toSize: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const eventBus = yield* EventBus;
    const provisioning = yield* ProvisioningServiceTag;
    const envelope = {
      id: "",
      occurredAt: new Date(),
      recordedAt: new Date(0),
      orgId: approval.orgId,
      ...requesterActor(approval),
      deviceId,
      correlationId: ulid(),
      schemaVersion: 1,
    };
    const rows = yield* dbTry("reading device", () =>
      db
        .select(cloudDeviceColumns)
        .from(devices)
        .innerJoin(cloudDevices, cloudDeviceJoin)
        .where(eq(devices.id, deviceId))
        .limit(1),
    );
    const device = rows[0];
    if (!device) return;

    const outcome = yield* Effect.either(
      provisioning.resize({
        deviceId,
        provider: device.provider,
        externalId: device.externalResourceId,
        sizeSku: toSize,
        wasRunning: device.state === "running",
      }),
    );
    if (outcome._tag === "Left") {
      const reason = String(outcome.left.cause ?? outcome.left.reason).slice(0, 500);
      yield* dbTry("recording resize failure", () =>
        db
          .update(cloudDevices)
          .set({ lastError: `resize to ${toSize} failed: ${reason}` })
          .where(eq(cloudDevices.deviceId, deviceId)),
      );
      yield* eventBus.publish([
        {
          ...envelope,
          type: "device.resize_failed",
          payload: { fromSize, toSize, approvalId: approval.id, reason },
        } satisfies DeviceEvent,
      ]);
      return;
    }
    const state = outcome.right.state === "running" ? "running" : "stopped";
    yield* dbTry("recording new size", () =>
      db.transaction(async (tx) => {
        await tx
          .update(cloudDevices)
          .set({ sizeSku: toSize, lastError: null })
          .where(eq(cloudDevices.deviceId, deviceId));
        await tx.update(devices).set({ state }).where(eq(devices.id, deviceId));
      }),
    );
    yield* eventBus.publish([
      {
        ...envelope,
        type: "device.resized",
        payload: { fromSize, toSize, approvalId: approval.id },
      } satisfies DeviceEvent,
    ]);
  }).pipe(
    Effect.catchAll((error) =>
      Effect.logError(`approval ${approval.id}: resize bookkeeping failed: ${String(error)}`),
    ),
  );
