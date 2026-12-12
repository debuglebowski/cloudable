import { Context, Data, type Effect } from "effect";

export class OffboardingRepoError extends Data.TaggedError("OffboardingRepoError")<{
  reason: "db_error";
  cause?: unknown;
}> {}

export interface OffboardingPerson {
  id: string;
  orgId: string;
  deactivatedAt: Date | null;
}

export interface OwnedDevice {
  id: string;
  name: string;
  /** Absent reads as `cloud`. A `physical` device (a Mac) has no provider or cloud resource. */
  kind?: "cloud" | "physical";
  provider: "azure" | "docker" | "fake" | null;
  externalResourceId: string | null;
}

/**
 * The offboarding-specific slice of persistence: looking up the person and
 * the devices they currently own, the person's still-live certificates,
 * and the two device-row mutations offboarding itself owns (state ->
 * stopped, owner cleared). Kept as its own port — distinct from the
 * `CertificateRevoker` and `DeviceArchiver` ports, which wrap unit
 * 12/15's business logic — so `offboardPerson`'s unit tests can run
 * against an in-memory fake with zero real Postgres/Drizzle involved.
 */
export interface OffboardingRepo {
  findPerson: (personId: string) => Effect.Effect<OffboardingPerson | null, OffboardingRepoError>;
  findOwnedDevices: (personId: string) => Effect.Effect<OwnedDevice[], OffboardingRepoError>;
  findLiveCertificateIds: (personId: string) => Effect.Effect<string[], OffboardingRepoError>;
  markDeviceStopped: (deviceId: string) => Effect.Effect<void, OffboardingRepoError>;
  clearDeviceOwner: (deviceId: string) => Effect.Effect<void, OffboardingRepoError>;
}

export class OffboardingRepoTag extends Context.Tag("OffboardingRepo")<
  OffboardingRepoTag,
  OffboardingRepo
>() {}
