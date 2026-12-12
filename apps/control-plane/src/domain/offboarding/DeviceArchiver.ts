import { Context, type Effect } from "effect";
import type { ProvisioningError } from "../../services/ProvisioningService";
import type {
  ArchiveDbError,
  DeviceAlreadyArchivedError,
  DeviceNotFoundError,
} from "../archive/errors";
import type { PhysicalDeviceConflictError } from "../device/physical-lifecycle";

/**
 * Port wrapping unit 15's real archive logic (`domain/archive/archive.ts`'s
 * `archiveDevice`), so `offboardPerson` can be unit-tested against a mock
 * without touching the database — mirrors how `ProvisioningServiceTag`
 * wraps cloud provisioning.
 */
export interface DeviceArchiver {
  archive: (
    deviceId: string,
    approvalId?: string,
  ) => Effect.Effect<
    void,
    ArchiveDbError | DeviceAlreadyArchivedError | DeviceNotFoundError | ProvisioningError
  >;
  /**
   * Archives a physical device (a Mac) for offboarding: revokes its credentials and unused
   * enroll tokens and records `device.physical_archived` with `trigger: "offboarding"`
   * (`domain/device/physical-lifecycle.ts`). Nothing to snapshot or tear down.
   */
  archivePhysical: (input: {
    deviceId: string;
    orgId: string;
    /** Who asked for the offboarding: a person, or the identity provider over SCIM. */
    actor: { actorType: "person" | "idp"; actorId: string };
    approvalId: string;
  }) => Effect.Effect<void, PhysicalDeviceConflictError>;
}

export class DeviceArchiverTag extends Context.Tag("DeviceArchiver")<
  DeviceArchiverTag,
  DeviceArchiver
>() {}
