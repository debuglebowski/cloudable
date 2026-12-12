import { HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema } from "@effect/platform";
import { Schema } from "effect";
import type { ApprovalResult } from "../../services/ApprovalService";
import { CurrentUserAuthentication } from "../middleware/auth";

export const toApprovalWire = (result: ApprovalResult) => ({
  ...result,
  createdAt: result.createdAt.toISOString(),
  expiresAt: result.expiresAt.toISOString(),
  decidedAt: result.decidedAt ? result.decidedAt.toISOString() : null,
});

const ActionType = Schema.Literal(
  "snapshot_restore",
  "break_glass",
  "admin_access",
  "offboarding",
  "package_install",
  "package_ensure",
  "approval_settings_change",
  "apt_repository",
  "device_resize",
);
/** What `POST /api/v1/approvals` accepts. Package installs and approval-settings changes are
 * requested through their own endpoints, which store what exactly is asked for. */
const DirectActionType = Schema.Literal(
  "snapshot_restore",
  "break_glass",
  "admin_access",
  "offboarding",
);
const Mode = Schema.Literal("none", "single", "dual");
const Status = Schema.Literal("pending", "approved", "rejected", "expired");
const DecisionValue = Schema.Literal("approved", "rejected");

/** Wire shape of an approval — mirrors `@cloudable/contracts`' `ApprovalResource`. */
export const ApprovalResource = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  actionType: ActionType,
  mode: Mode,
  status: Status,
  // Null when no person asked: SCIM started an offboarding (`payload.trigger` is "scim").
  requestedByPersonId: Schema.NullOr(Schema.String),
  targetDeviceId: Schema.NullOr(Schema.String),
  // Set only by person-targeted action types (today: `offboarding`) — see
  // `services/ApprovalService.ts`. Lets a caller (an approver deciding an
  // "Offboarding" approval, or the console) know WHO it's about, not just
  // that one is pending.
  targetPersonId: Schema.NullOr(Schema.String),
  reason: Schema.String,
  // What exactly is asked for: `{ packageName, op, versionPin }` for `package_install`,
  // `{ approvalModes }` for `approval_settings_change`, null otherwise.
  payload: Schema.NullOr(Schema.Unknown),
  requiredApprovals: Schema.Number,
  approvedCount: Schema.Number,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});

// `orgId`/`requestedByPersonId`/`personId` are gone from the wire: derived
// from `CurrentUserTag` (see `../middleware/auth.ts`) rather than trusted
// from the client — a caller can't request or decide an approval
// attributed to someone else, or in another org.
const CreateApprovalPayload = Schema.Struct({
  actionType: DirectActionType,
  targetDeviceId: Schema.NullOr(Schema.UUID),
  reason: Schema.String.pipe(Schema.minLength(1)),
});

const DecideApprovalPayload = Schema.Struct({
  decision: DecisionValue,
  reason: Schema.optional(Schema.String),
});

const ListApprovalsUrlParams = Schema.Struct({
  status: Schema.optional(Status),
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
});

const ListApprovalsResponse = Schema.Struct({
  items: Schema.Array(ApprovalResource),
  pageInfo: Schema.Struct({
    nextCursor: Schema.NullOr(Schema.String),
    hasMore: Schema.Boolean,
  }),
});

// Every endpoint may fail with any of these — see `http/handlers/approvals.ts`'s
// `mapError` for which `ApprovalError` reasons map to which status.
const create = HttpApiEndpoint.post("create", "/api/v1/approvals")
  .setPayload(CreateApprovalPayload)
  .addSuccess(ApprovalResource)
  .addError(HttpApiError.NotFound)
  .addError(HttpApiError.Conflict)
  .addError(HttpApiError.BadRequest)
  .addError(HttpApiError.InternalServerError);

const decide = HttpApiEndpoint.post(
  "decide",
)`/api/v1/approvals/${HttpApiSchema.param("id", Schema.String)}/decide`
  .setPayload(DecideApprovalPayload)
  .addSuccess(ApprovalResource)
  .addError(HttpApiError.NotFound)
  .addError(HttpApiError.Conflict)
  .addError(HttpApiError.BadRequest)
  // Only `decide` can refuse a self-approval — it is the only endpoint where the caller
  // and the requester can be the same person.
  .addError(HttpApiError.Forbidden)
  .addError(HttpApiError.InternalServerError);

const getById = HttpApiEndpoint.get(
  "getById",
)`/api/v1/approvals/${HttpApiSchema.param("id", Schema.String)}`
  .addSuccess(ApprovalResource)
  .addError(HttpApiError.NotFound)
  .addError(HttpApiError.Conflict)
  .addError(HttpApiError.BadRequest)
  .addError(HttpApiError.InternalServerError);

const list = HttpApiEndpoint.get("list", "/api/v1/approvals")
  .setUrlParams(ListApprovalsUrlParams)
  .addSuccess(ListApprovalsResponse)
  .addError(HttpApiError.NotFound)
  .addError(HttpApiError.Conflict)
  .addError(HttpApiError.BadRequest)
  .addError(HttpApiError.InternalServerError);

export const ApprovalsGroup = HttpApiGroup.make("approvals")
  .add(create)
  .add(decide)
  .add(getById)
  .add(list)
  .middleware(CurrentUserAuthentication);
