import { Effect } from "effect";
import { type ApprovalResult, ApprovalService } from "../../services/ApprovalService";
import { EventBus } from "../../services/EventBus";
import { type ProvisioningError, ProvisioningServiceTag } from "../../services/ProvisioningService";
import { requesterActor } from "../../services/approval-requester";
import { buildEvent } from "../build-event";
import { CertificateRevokerTag } from "./CertificateRevoker";
import { DeviceArchiverTag } from "./DeviceArchiver";
import { type OffboardingPerson, OffboardingRepoTag } from "./OffboardingRepo";
import { SessionTerminatorTag } from "./SessionTerminator";
import { OffboardingError } from "./errors";

export interface DeviceOffboardFailure {
  deviceId: string;
  cause: unknown;
}

export interface OffboardPersonOutcome {
  approvalId: string;
  /** `"approved"` means the sequence below ran for at least an attempt at every owned device; any other status means it never started. */
  status: ApprovalResult["status"];
  /** Devices that completed the full stop -> clear owner -> archive -> `device.offboarded` sequence. */
  devicesOffboarded: string[];
  /**
   * Devices whose sequence failed partway through. Each one is isolated —
   * one device failing does not stop the others from being attempted (see
   * the per-device loop below) — but see this unit's PR notes on the
   * residual risk of a device left mid-sequence (e.g. owner cleared but
   * not yet archived) when it fails between two of its own steps.
   */
  deviceFailures: DeviceOffboardFailure[];
}

/** Wraps any sub-service error into the orchestration's single error type, preserving the cause. */
const wrap = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, OffboardingError> =>
  effect.pipe(
    Effect.mapError((cause) => new OffboardingError({ reason: "sub_operation_failed", cause })),
  );

/** Who asked for an offboarding, as recorded on every event it writes. */
export interface OffboardingActor {
  readonly actorType: "person" | "idp";
  readonly actorId: string;
}

/**
 * Who starts an offboarding: an admin (a person), or SCIM, when the identity provider disabled
 * or removed the person. The action is the same either way (`docs/spec.md`, "Build the action
 * first, wire the trigger later"); only the requester differs.
 */
export type OffboardingRequester =
  | { readonly kind: "person"; readonly personId: string }
  | { readonly kind: "idp"; readonly actorId: string; readonly deactivatedAt: Date };

type SequenceServices =
  | OffboardingRepoTag
  | CertificateRevokerTag
  | DeviceArchiverTag
  | SessionTerminatorTag
  | ProvisioningServiceTag
  | EventBus;

/**
 * The actual work an APPROVED offboarding does: revoke live certificates,
 * then per owned device, stop -> clear owner -> archive -> `device.offboarded`.
 * Shared by both entry points below (`offboardPersonDetailed`'s immediate path
 * and `resumeOffboarding`'s deferred path) so there is exactly one place this
 * sequence — and its ordering guarantee — is implemented.
 *
 * ORDER (per device, and asserted by this file's tests):
 *   certificates revoked -> device stopped -> owner cleared -> archived -> `device.offboarded`
 *
 * Certificates are revoked ONCE for the whole person, up front, rather than
 * re-queried inside the per-device loop: a certificate's `deviceScope` can
 * cover multiple devices (or the literal "all"), so revoking per-device
 * iteration would either double-revoke a cert or need its own dedup
 * bookkeeping for no benefit. A cert-revocation failure IS fatal to the whole
 * call (no device is touched) — unlike a single device's own failure below,
 * this step is compliance-critical and person-wide, so failing fast here is
 * deliberate.
 *
 * Each owned device's sequence is isolated with `Effect.either`: one device
 * failing (e.g. a transient DB error during its own archive step) does not
 * stop the remaining devices from being attempted. This does NOT make an
 * individual device's own 3-step sequence transactional — a failure between
 * two of ITS OWN steps can still leave that one device in an intermediate
 * state (see this unit's PR notes).
 *
 * Safe to call twice for the same person (which `resumeOffboarding` relies
 * on): `OffboardingRepo.findLiveCertificateIds`/`findOwnedDevices` only ever
 * return certificates not yet revoked and devices not yet archived, so a
 * repeat call naturally finds nothing left to do rather than double-acting.
 */
const runOffboardingSequence = (
  person: OffboardingPerson,
  approvalId: string,
  actor: OffboardingActor,
  reason: string,
): Effect.Effect<
  { devicesOffboarded: string[]; deviceFailures: DeviceOffboardFailure[] },
  OffboardingError,
  SequenceServices
> =>
  Effect.gen(function* () {
    const repo = yield* OffboardingRepoTag;
    const certificateRevoker = yield* CertificateRevokerTag;
    const deviceArchiver = yield* DeviceArchiverTag;
    const sessionTerminator = yield* SessionTerminatorTag;
    const provisioning = yield* ProvisioningServiceTag;
    const eventBus = yield* EventBus;

    const liveCertificateIds = yield* wrap(repo.findLiveCertificateIds(person.id));
    // Carry the caller's actual free-text reason through to every revoked
    // certificate's record and event, not a generic "offboarding" literal —
    // an auditor reading the certificate/event trail should be able to
    // recover WHY access was revoked (e.g. "Terminated for cause, HR ticket
    // #4521"), not just that it happened during an offboarding flow.
    const revokeReason = `offboarding: ${reason}`;
    for (const certificateId of liveCertificateIds) {
      yield* wrap(certificateRevoker.revoke(certificateId, revokeReason));
      yield* wrap(
        eventBus.publish([
          buildEvent("access.certificate_revoked", {
            orgId: person.orgId,
            ...actor,
            deviceId: null,
            correlationId: approvalId,
            payload: { certificateId, reason: revokeReason },
          }),
        ]),
      );
    }

    const ownedDevices = yield* wrap(repo.findOwnedDevices(person.id));
    const devicesOffboarded: string[] = [];
    const deviceFailures: DeviceOffboardFailure[] = [];

    const clearOwner = (deviceId: string) =>
      Effect.gen(function* () {
        // Directory offboarding archives the device under its existing owner.
        if (actor.actorType === "idp") return;
        yield* wrap(repo.clearDeviceOwner(deviceId));
        yield* wrap(
          eventBus.publish([
            buildEvent("device.owner_cleared", {
              orgId: person.orgId,
              ...actor,
              deviceId,
              correlationId: approvalId,
              payload: { previousPersonId: person.id },
            }),
          ]),
        );
      });

    const recordOffboarded = (deviceId: string) =>
      wrap(
        eventBus.publish([
          buildEvent("device.offboarded", {
            orgId: person.orgId,
            ...actor,
            deviceId,
            correlationId: approvalId,
            payload: { previousOwnerId: person.id, approvalId },
          }),
        ]),
      );

    // Archiving a Mac revokes its device credentials and unused enroll tokens.
    const offboardOnePhysicalDevice = (deviceId: string): Effect.Effect<void, OffboardingError> =>
      Effect.gen(function* () {
        yield* clearOwner(deviceId);
        yield* wrap(
          deviceArchiver.archivePhysical({
            deviceId,
            orgId: person.orgId,
            actor,
            approvalId,
          }),
        );
        yield* recordOffboarded(deviceId);
      });

    const offboardOneDevice = (
      deviceId: string,
      provider: "azure" | "docker" | "fake",
      externalResourceId: string | null,
    ): Effect.Effect<void, OffboardingError> =>
      Effect.gen(function* () {
        // "Stop" the device. `ProvisioningService` has no bare `stop()` —
        // its `archive()` is the closest cloud-level equivalent (see this
        // unit's PR notes). A `not_found` here means the cloud resource is
        // already gone (or, in this build, was never created via
        // `provisioning.create` — no device-creation flow exists yet);
        // that is treated as already-stopped rather than a hard failure, so
        // offboarding a device seeded directly in Postgres still completes.
        yield* provisioning.archive(deviceId, provider, externalResourceId).pipe(
          Effect.catchTag("ProvisioningError", (error: ProvisioningError) =>
            error.reason === "not_found" ? Effect.void : Effect.fail(error),
          ),
          wrap,
        );

        yield* wrap(repo.markDeviceStopped(deviceId));
        yield* wrap(
          eventBus.publish([
            buildEvent("device.stopped", {
              orgId: person.orgId,
              ...actor,
              deviceId,
              correlationId: approvalId,
              payload: { initiator: "offboarding" },
            }),
          ]),
        );

        yield* clearOwner(deviceId);

        // Emits `device.archived` and starts the retention clock itself.
        yield* wrap(deviceArchiver.archive(deviceId, approvalId));

        // Archiving must actually kill any live terminal/SSH session on the
        // device, not just leave the DB saying it was terminated while a real connection
        // stays open. A no-op if the device had none.
        yield* wrap(
          sessionTerminator.terminateForDevice(person.orgId, deviceId, "policy_terminated"),
        );

        yield* recordOffboarded(deviceId);
      });

    for (const device of ownedDevices) {
      const result = yield* Effect.either(
        device.kind === "physical" || device.provider === null
          ? offboardOnePhysicalDevice(device.id)
          : offboardOneDevice(device.id, device.provider, device.externalResourceId),
      );
      if (result._tag === "Right") {
        devicesOffboarded.push(device.id);
      } else {
        deviceFailures.push({ deviceId: device.id, cause: result.left });
      }
    }

    return { devicesOffboarded, deviceFailures };
  });

/**
 * Approval-gated offboarding: requests approval, and — only
 * once it resolves to `"approved"` in the SAME call (mode `"none"`, or an
 * org policy that auto-grants) — runs `runOffboardingSequence` immediately.
 *
 * This is the richer variant — it reports what actually happened, which the
 * HTTP handler needs to build a meaningful response. `offboardPerson` below
 * is the exact `Effect<void, ...>` signature described in the spec and
 * delegates to this.
 *
 * A DENIED (or pending/expired) approval is a true no-op beyond the approval
 * record itself: no certs are queried or revoked, no device is touched.
 * This function returns `approval.status` unchanged, straight from
 * `ApprovalService.request`, without querying anything else. `"pending"`
 * (single/dual approval mode) is NOT abandoned, though — once that approval
 * is later decided, `resumeOffboarding` (below) picks up exactly where this
 * left off, keyed by the approval's own `targetPersonId`.
 */
export const offboardPersonDetailed = (
  personId: string,
  requestedByPersonId: string,
  reason: string,
): Effect.Effect<OffboardPersonOutcome, OffboardingError, SequenceServices | ApprovalService> =>
  requestOffboarding(personId, { kind: "person", personId: requestedByPersonId }, reason);

/**
 * `offboardPersonDetailed` for any requester, a person or SCIM. SCIM's request carries no
 * requesting person: `approval.requested` names the identity provider as actor, and the
 * approval's payload says `{ trigger: "scim", actorId }` so whoever decides it can see why.
 */
export const requestOffboarding = (
  personId: string,
  requester: OffboardingRequester,
  reason: string,
): Effect.Effect<OffboardPersonOutcome, OffboardingError, SequenceServices | ApprovalService> =>
  Effect.gen(function* () {
    const repo = yield* OffboardingRepoTag;
    const approvals = yield* ApprovalService;

    const person = yield* wrap(repo.findPerson(personId));
    if (!person) {
      return yield* Effect.fail(
        new OffboardingError({ reason: "person_not_found", cause: personId }),
      );
    }

    // Person-level action: it may affect several devices, so
    // `targetDeviceId` is legitimately null here (see this unit's PR notes).
    // `targetPersonId` is what `resumeOffboarding` later looks this approval
    // back up by — without it, a pending offboarding approval would carry no
    // record of WHO it's for once this call returns.
    const approval = yield* wrap(
      approvals.request({
        orgId: person.orgId,
        actionType: "offboarding",
        requestedByPersonId: requester.kind === "person" ? requester.personId : null,
        ...(requester.kind === "idp"
          ? {
              requestedByIdp: requester.actorId,
              scimDeactivatedAt: requester.deactivatedAt,
              payload: {
                trigger: "scim",
                actorId: requester.actorId,
                deactivatedAt: requester.deactivatedAt.toISOString(),
              },
            }
          : {}),
        targetDeviceId: null,
        targetPersonId: personId,
        reason,
      }),
    );

    // Only an already-granted approval proceeds. Denied/pending/expired halt
    // right here — no certs queried, no device touched: a confirmation
    // dialog is self-approval and is not an approval.
    if (approval.status !== "approved" || approval.reused) {
      return {
        approvalId: approval.id,
        status: approval.status,
        devicesOffboarded: [],
        deviceFailures: [],
      };
    }

    if (requester.kind === "idp") {
      // The approval is durable. Archive in the background so Entra can continue syncing.
      yield* resumeOffboarding(approval.id, person.orgId).pipe(
        Effect.tap((result) =>
          result.deviceFailures.length
            ? Effect.logError("SCIM offboarding failed for some devices", result)
            : Effect.void,
        ),
        Effect.catchAllCause((cause) => Effect.logError("SCIM offboarding failed", cause)),
        Effect.forkDaemon,
      );
      return {
        approvalId: approval.id,
        status: approval.status,
        devicesOffboarded: [],
        deviceFailures: [],
      };
    }

    const { devicesOffboarded, deviceFailures } = yield* runOffboardingSequence(
      person,
      approval.id,
      requesterActor(approval),
      reason,
    );

    return {
      approvalId: approval.id,
      status: approval.status,
      devicesOffboarded,
      deviceFailures,
    };
  });

/**
 * `offboardPerson(personId, requestedByPersonId, reason): Effect<void, ...>`
 * — the exact signature this unit's spec describes. See
 * `offboardPersonDetailed` above for the full behavior; this is a thin
 * `Effect.asVoid` wrapper for callers (and tests) that only care about
 * success/failure, not the outcome detail.
 */
export const offboardPerson = (
  personId: string,
  requestedByPersonId: string,
  reason: string,
): Effect.Effect<void, OffboardingError, SequenceServices | ApprovalService> =>
  offboardPersonDetailed(personId, requestedByPersonId, reason).pipe(Effect.asVoid);

/**
 * Resumes offboarding once a PENDING approval (single/dual approval mode —
 * `offboardPersonDetailed` returned `status: "pending"` and touched nothing
 * beyond the approval record itself) has since been decided by
 * `ApprovalService.decide()`. There is no webhook wiring `decide()` straight
 * into this — same "sync" shape `ElevationService.syncApproval` already uses
 * for admin-access elevations (see that file's doc comment) rather than a
 * push callback: the caller (console button, or a future poll) re-checks and
 * this resumes if there's anything to resume.
 *
 * Looked up by `approvalId` alone — `targetPersonId` (this iteration's new
 * column on `approvals`, see `services/ApprovalService.ts`) is what makes
 * that possible; before it existed there was no way to recover WHICH person
 * a pending offboarding approval was even for once the original HTTP
 * response was gone.
 *
 * A safe no-op, callable repeatedly: still pending returns unchanged;
 * already resumed once finds no live certificates or owned (non-archived)
 * devices left and simply returns empty results, per
 * `runOffboardingSequence`'s own idempotency note.
 */
export const resumeOffboarding = (
  approvalId: string,
  orgId: string,
): Effect.Effect<OffboardPersonOutcome, OffboardingError, SequenceServices | ApprovalService> =>
  Effect.gen(function* () {
    const repo = yield* OffboardingRepoTag;
    const approvals = yield* ApprovalService;

    const approval = yield* wrap(approvals.status(approvalId, orgId));
    if (approval.actionType !== "offboarding" || !approval.targetPersonId) {
      return yield* Effect.fail(
        new OffboardingError({ reason: "invalid_approval", cause: approvalId }),
      );
    }

    const empty = {
      approvalId: approval.id,
      status: approval.status,
      devicesOffboarded: [],
      deviceFailures: [],
    };
    if (approval.status !== "approved") return empty;

    const person = yield* wrap(repo.findPerson(approval.targetPersonId));
    if (!person) {
      return yield* Effect.fail(
        new OffboardingError({ reason: "person_not_found", cause: approval.targetPersonId }),
      );
    }

    if (approval.requestedByPersonId === null) {
      const payload = approval.payload as { deactivatedAt?: string } | null;
      const deactivatedAt = person.deactivatedAt;
      // Discard a stale request after the directory reactivates the person.
      if (
        deactivatedAt === null ||
        (payload?.deactivatedAt !== undefined
          ? payload.deactivatedAt !== deactivatedAt.toISOString()
          : deactivatedAt > approval.createdAt)
      )
        return empty;
    }

    const { devicesOffboarded, deviceFailures } = yield* runOffboardingSequence(
      person,
      approval.id,
      requesterActor(approval),
      approval.reason,
    );

    return {
      approvalId: approval.id,
      status: approval.status,
      devicesOffboarded,
      deviceFailures,
    };
  });
