import { HttpApiEndpoint, HttpApiGroup } from "@effect/platform";
import { Schema } from "effect";
import {
  EnrollmentConflictError,
  EnrollmentNotFoundError,
} from "../../domain/enrollment/enrollment";
import { CurrentUserAuthentication } from "../middleware/auth";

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

export const EnrollmentGroup = HttpApiGroup.make("enrollment")
  .add(
    // Shows the plain token once. It works once, for 7 days.
    HttpApiEndpoint.post("createToken", "/:id/enroll-tokens")
      .setPath(deviceIdPath)
      .addSuccess(
        Schema.Struct({
          enrollToken: enrollTokenSchema,
          token: Schema.String,
          command: Schema.String,
        }),
        { status: 201 },
      )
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
  .prefix("/api/v1/devices")
  .middleware(CurrentUserAuthentication);
