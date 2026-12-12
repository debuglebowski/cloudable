// ---------------------------------------------------------------------------
// What happens when the last approver says yes, for the approval types whose
// action is carried out by the control plane itself rather than resumed by the
// person who asked (restore and elevation each have a `sync` endpoint the
// requester calls; see their handlers).
//
// Offboarding runs here too. It still has its `sync` endpoint, and running it
// twice is safe. But an offboarding SCIM asked for has nobody to press "Check
// again", so the approval itself starts it.
//
// Runs once per approval: `ApprovalService.decide` flips a request to
// `approved` exactly once, under a row lock, and only that call reaches here.
// ---------------------------------------------------------------------------
import { Effect } from "effect";
import type { Db } from "../../db/layer";
import type { ApprovalResult, ApprovalService } from "../../services/ApprovalService";
import type { EventBus } from "../../services/EventBus";
import type { ProvisioningServiceTag } from "../../services/ProvisioningService";
import type { TunnelServer } from "../../tunnel/server";
import type { DeviceService } from "../device/DeviceService";
import { applyApprovedEnsureEdit } from "../device/package-ensure";
import { decodePackageInstallPayload, queuePackageAction } from "../device/package-request";
import { applyApprovedResize } from "../device/resize";
import { resumeOffboarding } from "../offboarding";
import type { CertificateRevokerTag } from "../offboarding/CertificateRevoker";
import type { DeviceArchiverTag } from "../offboarding/DeviceArchiver";
import type { OffboardingRepoTag } from "../offboarding/OffboardingRepo";
import type { SessionTerminatorTag } from "../offboarding/SessionTerminator";
import { applyApprovalSettingsChange } from "../organisation/approval-settings-change";
import { applyApprovedAptRepositoryChange } from "../organisation/apt-repositories";

export const carryOutApproved = (
  approval: ApprovalResult,
): Effect.Effect<
  void,
  never,
  | Db
  | EventBus
  | TunnelServer
  | DeviceService
  | ProvisioningServiceTag
  | ApprovalService
  | OffboardingRepoTag
  | CertificateRevokerTag
  | DeviceArchiverTag
  | SessionTerminatorTag
> => {
  if (approval.status !== "approved") return Effect.void;
  switch (approval.actionType) {
    case "package_install": {
      const payload = decodePackageInstallPayload(approval.payload);
      if (
        payload._tag === "None" ||
        approval.targetDeviceId === null ||
        approval.requestedByPersonId === null
      ) {
        return Effect.logError(`approval ${approval.id}: package_install payload unreadable`);
      }
      return queuePackageAction({
        deviceId: approval.targetDeviceId,
        orgId: approval.orgId,
        requestedByPersonId: approval.requestedByPersonId,
        payload: payload.value,
      }).pipe(
        Effect.asVoid,
        // The approval stands either way; it is evidence of the decision. The usual reason
        // this fails is another action on the same package still waiting, and the person can
        // ask again once it settles.
        Effect.catchAll((error) =>
          Effect.logWarning(
            `approval ${approval.id}: granted, but the package action was not queued: ${error.error.message}`,
          ),
        ),
      );
    }
    case "package_ensure":
      return applyApprovedEnsureEdit(approval);
    case "device_resize":
      return applyApprovedResize(approval);
    case "apt_repository":
      return applyApprovedAptRepositoryChange(approval);
    case "approval_settings_change":
      return applyApprovalSettingsChange(approval).pipe(
        Effect.catchAll((error) =>
          Effect.logError(
            `approval ${approval.id}: granted, but the settings were not applied: ${error.reason}`,
          ),
        ),
      );
    case "offboarding":
      // Stopping and archiving devices takes minutes; the approver's request does not wait.
      return resumeOffboarding(approval.id, approval.orgId).pipe(
        Effect.tap((outcome) =>
          outcome.deviceFailures.length === 0
            ? Effect.void
            : Effect.logError(
                `approval ${approval.id}: offboarding left ${outcome.deviceFailures.length} device(s) unfinished; "Check again" retries`,
              ),
        ),
        Effect.catchAll((error) =>
          Effect.logError(`approval ${approval.id}: offboarding failed: ${error.reason}`),
        ),
        Effect.forkDaemon,
        Effect.asVoid,
      );
    default:
      return Effect.void;
  }
};
