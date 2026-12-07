import { Context, type Effect } from "effect";
import type { ProvisioningError } from "../../services/ProvisioningService";
import type {
  ArchiveDbError,
  DeviceAlreadyArchivedError,
  DeviceNotFoundError,
} from "../archive/errors";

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
}

export class DeviceArchiverTag extends Context.Tag("DeviceArchiver")<
  DeviceArchiverTag,
  DeviceArchiver
>() {}
