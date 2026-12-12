import { HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";
import { InvalidDeviceRequestError } from "../../domain/device/errors";
import { PhysicalDeviceConflictError } from "../../domain/device/physical-lifecycle";
import {
  EnrollmentConflictError,
  EnrollmentNotFoundError,
} from "../../domain/enrollment/enrollment";
import { CurrentUserAuthentication } from "../middleware/auth";
import { deviceSummarySchema } from "./devices";

/**
 * Enroll tokens and device credentials for one device (decision D8). The owner or an admin.
 * Each change is recorded. No response ever lists a secret; the plain enroll token appears
 * once, in the create response. See `docs/agents.md`, "Enroll tokens".
 */
const enrollTokenSchema = Schema.Struct({
  id: Schema.String,
  deviceId: Schema.String,
  status: Schema.Literal("active", "used", "revoked", "expired"),
  createdByPersonId: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  usedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  revokedByPersonId: Schema.NullOr(Schema.String),
});

const deviceCredentialSchema = Schema.Struct({
  id: Schema.String,
  deviceId: Schema.String,
  status: Schema.Literal("active", "revoked", "replaced"),
  enrollTokenId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  revokedByPersonId: Schema.NullOr(Schema.String),
});

const deviceIdPath = Schema.Struct({ id: Schema.UUID });

const enrollTokenCreatedFields = {
  enrollToken: enrollTokenSchema,
  token: Schema.String,
  command: Schema.String,
  macPackage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        url: Schema.String,
        enrollCommand: Schema.String,
        notarized: Schema.Boolean,
      }),
    ),
  ),
};

export const EnrollmentGroup = HttpApiGroup.make("enrollment")
  .add(
    // Adds a Mac (Mac plan, section 2; decision D5) and its first enroll token. A member adds
    // one for themselves; an admin for any person in the org. Shows the plain token once.
    // A static path: no `POST /:id` exists for it to collide with.
    HttpApiEndpoint.post("addPhysical", "/physical")
      .setPayload(
        Schema.Struct({
          platform: Schema.Literal("darwin"),
          ownerPersonId: Schema.optional(Schema.UUID),
          name: Schema.optional(Schema.String),
        }),
      )
      .addSuccess(Schema.Struct({ device: deviceSummarySchema, ...enrollTokenCreatedFields }), {
        status: 201,
      })
      .addError(InvalidDeviceRequestError, { status: 422 }),
  )
  .add(
    // Shows the plain token once. It works once, for 7 days.
    HttpApiEndpoint.post("createToken", "/:id/enroll-tokens")
      .setPath(deviceIdPath)
      .addSuccess(Schema.Struct(enrollTokenCreatedFields), { status: 201 })
      .addError(EnrollmentNotFoundError, { status: 404 })
      .addError(EnrollmentConflictError, { status: 409 }),
  )
  .add(
    HttpApiEndpoint.get("list", "/:id/enrollment")
      .setPath(deviceIdPath)
      .addSuccess(
        Schema.Struct({
          enrollTokens: Schema.Array(enrollTokenSchema),
          credentials: Schema.Array(deviceCredentialSchema),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("revokeToken", "/:id/enroll-tokens/:tokenId/revoke")
      .setPath(Schema.Struct({ id: Schema.UUID, tokenId: Schema.UUID }))
      .addSuccess(enrollTokenSchema)
      .addError(EnrollmentNotFoundError, { status: 404 })
      .addError(EnrollmentConflictError, { status: 409 }),
  )
  .add(
    // The device's next attest with it fails. Its current session runs out within 15 minutes.
    HttpApiEndpoint.post("revokeCredential", "/:id/credentials/:credentialId/revoke")
      .setPath(Schema.Struct({ id: Schema.UUID, credentialId: Schema.UUID }))
      .addSuccess(deviceCredentialSchema)
      .addError(EnrollmentNotFoundError, { status: 404 })
      .addError(EnrollmentConflictError, { status: 409 }),
  )
  .add(
    // Reports a Mac lost (Mac plan, section 7). The owner or an admin. Revokes the Mac's
    // credentials and unused enroll tokens, and the owner's sign-in, SSH certificates and live
    // sessions. Recorded as `device.reported_lost`. A cloud device: 422.
    HttpApiEndpoint.post("reportLost", "/:id/report-lost")
      .setPath(deviceIdPath)
      .addSuccess(
        Schema.Struct({
          device: deviceSummarySchema,
          revoked: Schema.Struct({
            deviceCredentials: Schema.Number,
            enrollTokens: Schema.Number,
            certificates: Schema.Number,
            sessions: Schema.Number,
            signIn: Schema.Boolean,
          }),
        }),
      )
      .addError(PhysicalDeviceConflictError, { status: 409 }),
  )
  .add(
    // Marks a lost Mac found. Restores nothing: it enrolls again with a new enroll token.
    HttpApiEndpoint.post("markFound", "/:id/mark-found")
      .setPath(deviceIdPath)
      .addSuccess(Schema.Struct({ device: deviceSummarySchema }))
      .addError(PhysicalDeviceConflictError, { status: 409 }),
  )
  .prefix("/api/v1/devices")
  .middleware(CurrentUserAuthentication);
