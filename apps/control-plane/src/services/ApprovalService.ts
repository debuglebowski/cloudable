import type { DomainEvent } from "@cloudable/events";
import {
  events,
  type SettingRow,
  approvalDecisions,
  approvals,
  devices,
  people,
  resolveSetting,
  settingValues,
} from "@cloudable/schema";
import { type SQL, and, desc, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { type Context, Data, Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../db/layer";
import { toEventRows } from "./EventBus";
import { requesterActor } from "./approval-requester";

export type ApprovalActionType =
  | "snapshot_restore"
  | "break_glass"
  | "admin_access"
  | "offboarding"
  | "package_install"
  | "package_ensure"
  | "approval_settings_change"
  | "apt_repository"
  | "device_resize";
export type ApprovalMode = "none" | "single" | "dual";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type ApprovalDecisionValue = "approved" | "rejected";

export interface ApprovalRequest {
  orgId: string;
  actionType: ApprovalActionType;
  /** Null only when no person asked: SCIM started an offboarding. Set `requestedByIdp` then. */
  requestedByPersonId: string | null;
  /** The `idp` actor id recorded on `approval.requested` when `requestedByPersonId` is null
   * (`scim:<tokenId>`). Ignored otherwise. */
  requestedByIdp?: string | undefined;
  scimDeactivatedAt?: Date | undefined;
  targetDeviceId: string | null;
  /** A person-targeted action (today: only `offboarding`) sets this instead of
   * `targetDeviceId`. Optional, not just nullable — most call sites never set it. */
  targetPersonId?: string | null;
  reason: string;
  /** What exactly is asked for, when the target alone does not say it. Stored on the approval
   * and shown to the approver; see `approvals.payload`. */
  payload?: unknown;
  /**
   * A minimum mode a caller can require ON TOP OF whatever the org has configured for
   * `actionType` — e.g. `domain/archive/approval-escalation.ts`'s `resolveRestoreApprovalFloor`
   * escalating `"full"`-mode snapshot restores to always be at least `"dual"`, regardless of
   * the org's own `approval_mode:snapshot_restore` setting. Same concept as
   * `domain/elevation/policy.ts`'s `requiredApprovalModeFloor`, but enforced structurally
   * here rather than as a pre-check the caller has to run itself: the org's configured mode
   * is clamped UP to this floor, never down, so a weaker org configuration (e.g. `"none"`)
   * can never satisfy less than what the caller requires. Omitted (the common case) means no
   * floor beyond the org's own configured mode.
   */
  requiredModeFloor?: ApprovalMode | undefined;
}

export interface ApprovalResult {
  id: string;
  orgId: string;
  actionType: ApprovalActionType;
  mode: ApprovalMode;
  status: ApprovalStatus;
  /** Null when no person asked (SCIM started an offboarding); see `requesterActor`. */
  requestedByPersonId: string | null;
  targetDeviceId: string | null;
  targetPersonId: string | null;
  reason: string;
  payload: unknown;
  requiredApprovals: number;
  /** Count of distinct people who have recorded an "approved" decision so far. */
  approvedCount: number;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  reused?: boolean;
}

export class ApprovalError extends Data.TaggedError("ApprovalError")<{
  reason:
    | "not_found"
    | "already_decided"
    | "duplicate_decision"
    | "self_approval"
    // The decider is the person the request is about, or owns the device it is about.
    | "conflict_of_interest"
    | "reason_required"
    | "query_failed"
    | "insert_failed"
    | "request_superseded";
  cause?: unknown;
}> {}

type ApprovalRow = typeof approvals.$inferSelect;

export { requesterActor };

// No policy configured for an action type: require at least one approval —
// the safe default for actions this object exists to gate.
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "single";

const REQUIRED_APPROVALS_BY_MODE: Record<ApprovalMode, number> = {
  none: 0,
  single: 1,
  dual: 2,
};

// Same rank table as `domain/elevation/policy.ts`'s `APPROVAL_MODE_RANK` — used below to
// clamp a resolved org mode UP to a caller-required floor, never down.
const APPROVAL_MODE_RANK: Record<ApprovalMode, number> = { none: 0, single: 1, dual: 2 };

/** The stricter of `configured` (the org's own policy) and `floor` (a caller's minimum
 * requirement) — never weaker than either. */
const applyModeFloor = (configured: ApprovalMode, floor: ApprovalMode | undefined): ApprovalMode =>
  floor !== undefined && APPROVAL_MODE_RANK[floor] > APPROVAL_MODE_RANK[configured]
    ? floor
    : configured;

// Approval requests are time-boxed — an undecided request doesn't linger
// forever (see `expireOverdueApprovals`).
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

// `resolveSetting`'s chain requires a `deviceId`; org-scoped actions (no
// target device) pass this nil id so they can never accidentally match a
// real device-scoped override.
const NIL_DEVICE_ID = "00000000-0000-0000-0000-000000000000";

// `actorId` is NOT NULL on the events table — this is the well-known sentinel
// for `actorType: "system"`. The conceptual model treats a null actor_id as
// meaning "actor_type is system", but this table's column is non-null, so a
// system actor is still identified, just by this fixed id rather than null.
const SYSTEM_ACTOR_ID = "system";

// Exported so other real domains reading/writing this same setting (the
// Organisation page's approval-mode-per-action-type editor) use the exact
// same key format rather than risking a second, drifting string template.
export const settingKeyFor = (actionType: ApprovalActionType) => `approval_mode:${actionType}`;

const resolveApprovalMode = (
  db: Context.Tag.Service<typeof Db>,
  orgId: string,
  targetDeviceId: string | null,
  actionType: ApprovalActionType,
): Effect.Effect<ApprovalMode, ApprovalError> =>
  Effect.gen(function* () {
    const key = settingKeyFor(actionType);
    const rows = yield* Effect.tryPromise({
      try: () => db.select().from(settingValues).where(eq(settingValues.key, key)),
      catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
    });

    // Approval modes are org-wide: a profile cannot set them (`domain/profile/setting-keys.ts`),
    // so a profile row is ignored even if one were ever written.
    const settingRows: SettingRow<ApprovalMode>[] = rows
      .filter((row) => row.scopeType !== "profile")
      .map((row) => ({
        scopeType: row.scopeType,
        scopeId: row.scopeId,
        key: row.key,
        value: row.value as ApprovalMode,
        source: row.source,
      }));

    const resolved = resolveSetting(key, settingRows, {
      orgId,
      profileId: null,
      deviceId: targetDeviceId ?? NIL_DEVICE_ID,
    });

    return resolved?.value ?? DEFAULT_APPROVAL_MODE;
  });

const toResult = (row: ApprovalRow, approvedCount: number): ApprovalResult => ({
  id: row.id,
  orgId: row.orgId,
  actionType: row.actionType,
  mode: row.mode,
  status: row.status,
  requestedByPersonId: row.requestedByPersonId,
  targetDeviceId: row.targetDeviceId,
  targetPersonId: row.targetPersonId,
  reason: row.reason,
  payload: row.payload ?? null,
  requiredApprovals: row.requiredApprovals,
  approvedCount,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  decidedAt: row.decidedAt,
});

const requestActor = (req: ApprovalRequest) =>
  requesterActor({
    requestedByPersonId: req.requestedByPersonId,
    payload: { actorId: req.requestedByIdp },
  });

const baseEnvelope = (
  row: Pick<ApprovalRow, "orgId" | "targetDeviceId">,
  actorType: "person" | "system" | "idp",
  actorId: string,
  correlationId: string,
) => ({
  // Overwritten by `toEventRows` (see EventBus.ts), which assigns the real
  // ULID/recordedAt at write time — placeholders here only satisfy the
  // envelope's shape.
  id: "",
  recordedAt: new Date(),
  occurredAt: new Date(),
  orgId: row.orgId,
  actorType,
  actorId,
  deviceId: row.targetDeviceId,
  correlationId,
  schemaVersion: 1,
});

export interface ListApprovalsParams {
  // Required, not optional: the caller's own org (`CurrentUserTag.orgId`),
  // never omitted — an omitted filter here would list every org's
  // approvals, which is exactly the cross-tenant leak real session auth
  // exists to close.
  orgId: string;
  status?: ApprovalStatus | undefined;
  /** Only requests this person made. Set for a caller who is neither approver nor admin. */
  requestedByPersonId?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export interface ListApprovalsResult {
  items: ApprovalResult[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface Cursor {
  createdAt: Date;
  id: string;
}

const encodeCursor = (row: Pick<ApprovalRow, "createdAt" | "id">): string =>
  Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");

const decodeCursor = (cursor: string): Cursor | null => {
  try {
    const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (!iso || !id) return null;
    const createdAt = new Date(iso);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
};

/**
 * The generic approval object: single/dual-control gate for
 * sensitive actions (snapshot restore, break-glass, admin access,
 * offboarding). Approval mode is policy, resolved per action type through
 * the org -> device chain (`resolveSetting`; a profile cannot set it), then
 * clamped up to `ApprovalRequest.requiredModeFloor` when the caller passes
 * one — a caller-side escalation (see `domain/archive/approval-escalation.ts`)
 * always wins over a weaker org configuration; the org's own mode can never
 * be used to satisfy less than a caller's required floor.
 *
 * Every decision writes an event, granted or denied — denials are evidence
 * and are never silently dropped. Even a "none"-mode auto-approval still
 * creates a record and emits both `approval.requested` and
 * `approval.granted`, because even auto-approval is evidence.
 */
export class ApprovalService extends Effect.Service<ApprovalService>()("ApprovalService", {
  effect: Effect.gen(function* () {
    const db = yield* Db;

    // `orgId` is the caller's own org — an approval belonging to a
    // DIFFERENT org resolves to the same `not_found` as one that doesn't
    // exist, same reasoning as `DeviceService.fetchDevice`.
    const getRow = (approvalId: string, orgId: string): Effect.Effect<ApprovalRow, ApprovalError> =>
      Effect.gen(function* () {
        const rows = yield* Effect.tryPromise({
          try: () => db.select().from(approvals).where(eq(approvals.id, approvalId)).limit(1),
          catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
        });
        const row = rows[0];
        if (!row || row.orgId !== orgId) {
          return yield* Effect.fail(new ApprovalError({ reason: "not_found" }));
        }
        return row;
      });

    const countApproved = (approvalId: string): Effect.Effect<string[], ApprovalError> =>
      Effect.tryPromise({
        try: () =>
          db
            .select({ personId: approvalDecisions.personId })
            .from(approvalDecisions)
            .where(
              and(
                eq(approvalDecisions.approvalId, approvalId),
                eq(approvalDecisions.decision, "approved"),
              ),
            )
            .then((rows) => rows.map((r) => r.personId)),
        catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
      });

    const previousOffboarding = async (
      tx: Parameters<Parameters<Db["Type"]["transaction"]>[0]>[0],
      req: ApprovalRequest,
    ) => {
      if (!req.scimDeactivatedAt || !req.targetPersonId) return undefined;
      const [person] = await tx
        .select({ deactivatedAt: people.deactivatedAt })
        .from(people)
        .where(and(eq(people.id, req.targetPersonId), eq(people.orgId, req.orgId)))
        .for("no key update")
        .limit(1);
      if (person?.deactivatedAt?.getTime() !== req.scimDeactivatedAt.getTime()) {
        throw new ApprovalError({ reason: "request_superseded" });
      }
      const [existing] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.orgId, req.orgId),
            eq(approvals.targetPersonId, req.targetPersonId),
            eq(approvals.actionType, "offboarding"),
            or(
              and(
                eq(approvals.status, "pending"),
                gt(approvals.expiresAt, new Date()),
                sql`${approvals.requestedByPersonId} is not null`,
              ),
              and(
                isNull(approvals.requestedByPersonId),
                gte(approvals.createdAt, req.scimDeactivatedAt),
              ),
            ),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1);
      return existing;
    };

    /**
     * Inserts a `pending` row, immediately flips it to `approved`, and
     * emits `approval.requested` -> `approval.granted` in one transaction —
     * mode `"none"`'s behavior (even auto-approval is evidence). The single
     * shared path behind BOTH `request()`'s own mode-resolution below (when
     * the *floor-clamped* mode is `"none"`) AND `requestAutoApproved()` — the
     * org-policy bypass `ElevationService` uses for its `"always"`
     * admin-access policy, which forces this same outcome
     * unconditionally, without resolving mode from settings at all. Before
     * this, that `"always"` path hand-rolled its own raw `approvals` insert
     * directly against `ElevationRepo`, with no approval-level events of its
     * own — this is the one code path both callers now share.
     *
     * `mode` is passed in, never resolved here: `requestAutoApproved`'s whole
     * point is to grant regardless of configured settings (`"none"`,
     * unconditionally), while `request()`'s own "none" branch must resolve
     * AND floor-clamp *before* deciding whether auto-approval even applies —
     * doing that resolution inside this function would auto-grant an action
     * whose floor requires real sign-off just because the org's own setting
     * happens to be `"none"` (exactly the bug `requiredModeFloor` exists to
     * prevent).
     */
    const autoApprove = (
      req: ApprovalRequest,
      mode: ApprovalMode,
    ): Effect.Effect<ApprovalResult, ApprovalError> =>
      Effect.gen(function* () {
        if (!req.reason.trim()) {
          return yield* Effect.fail(new ApprovalError({ reason: "reason_required" }));
        }

        const requiredApprovals = REQUIRED_APPROVALS_BY_MODE[mode];
        const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);

        // The state change and its events are written in one transaction —
        // a request row committing with no matching `approval.requested`/
        // `approval.granted` events would silently break the evidence trail.
        const granted = yield* Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const previous = await previousOffboarding(tx, req);
              if (previous) return { ...toResult(previous, 0), reused: true };
              const [requested] = await tx
                .insert(approvals)
                .values({
                  orgId: req.orgId,
                  actionType: req.actionType,
                  mode,
                  status: "pending",
                  requestedByPersonId: req.requestedByPersonId,
                  targetDeviceId: req.targetDeviceId,
                  targetPersonId: req.targetPersonId ?? null,
                  reason: req.reason,
                  payload: req.payload ?? null,
                  requiredApprovals,
                  expiresAt,
                })
                .returning();
              if (!requested) throw new Error("approvals insert returned no row");

              const correlationId = ulid();

              // Still creates a record and emits requested -> granted
              // immediately, since even auto-approval is evidence.
              const [granted] = await tx
                .update(approvals)
                .set({ status: "approved", decidedAt: new Date() })
                .where(eq(approvals.id, requested.id))
                .returning();
              if (!granted) throw new Error("approvals update returned no row");

              const eventsToInsert: DomainEvent[] = [
                {
                  ...baseEnvelope(
                    requested,
                    requestActor(req).actorType,
                    requestActor(req).actorId,
                    correlationId,
                  ),
                  type: "approval.requested",
                  payload: {
                    actionType: req.actionType,
                    actionRef:
                      req.targetDeviceId ??
                      req.targetPersonId ??
                      req.requestedByPersonId ??
                      requestActor(req).actorId,
                    reason: req.reason,
                    mode,
                  },
                },
                {
                  ...baseEnvelope(granted, "system", SYSTEM_ACTOR_ID, correlationId),
                  type: "approval.granted",
                  payload: { approverIds: [], actionType: req.actionType },
                },
              ];
              await tx.insert(events).values(toEventRows(eventsToInsert));
              return toResult(granted, 0);
            }),
          catch: (cause) =>
            cause instanceof ApprovalError
              ? cause
              : new ApprovalError({ reason: "insert_failed", cause }),
        });

        return granted;
      });

    const request = (req: ApprovalRequest): Effect.Effect<ApprovalResult, ApprovalError> =>
      Effect.gen(function* () {
        if (!req.reason.trim()) {
          return yield* Effect.fail(new ApprovalError({ reason: "reason_required" }));
        }

        const configuredMode = yield* resolveApprovalMode(
          db,
          req.orgId,
          req.targetDeviceId,
          req.actionType,
        );
        // Clamped up to the caller's floor (never down) *before* deciding whether this
        // resolves to auto-approval — resolving the raw configured mode first would let an
        // org's own `"none"` setting silently skip approval for an action whose caller
        // required at least `"dual"`, which is exactly the gap `requiredModeFloor` closes.
        // A change to approval settings always needs a real sign-off: an org that set every
        // mode to "none" must not be able to set this one to "none" too and wave its own
        // change through.
        const floor =
          req.actionType === "approval_settings_change"
            ? applyModeFloor("single", req.requiredModeFloor)
            : req.requiredModeFloor;
        const mode = applyModeFloor(configuredMode, floor);
        if (mode === "none") {
          return yield* autoApprove(req, mode);
        }

        const requiredApprovals = REQUIRED_APPROVALS_BY_MODE[mode];
        const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);

        // The state change and its event are written in one transaction —
        // a request row committing with no matching `approval.requested`
        // event would silently break the evidence trail.
        const requested = yield* Effect.tryPromise({
          try: () =>
            db.transaction(async (tx) => {
              const previous = await previousOffboarding(tx, req);
              if (previous) return { ...toResult(previous, 0), reused: true };
              const [requested] = await tx
                .insert(approvals)
                .values({
                  orgId: req.orgId,
                  actionType: req.actionType,
                  mode,
                  status: "pending",
                  requestedByPersonId: req.requestedByPersonId,
                  targetDeviceId: req.targetDeviceId,
                  targetPersonId: req.targetPersonId ?? null,
                  reason: req.reason,
                  payload: req.payload ?? null,
                  requiredApprovals,
                  expiresAt,
                })
                .returning();
              if (!requested) throw new Error("approvals insert returned no row");

              const eventToInsert: DomainEvent = {
                ...baseEnvelope(
                  requested,
                  requestActor(req).actorType,
                  requestActor(req).actorId,
                  ulid(),
                ),
                type: "approval.requested",
                payload: {
                  actionType: req.actionType,
                  actionRef:
                    req.targetDeviceId ??
                    req.targetPersonId ??
                    req.requestedByPersonId ??
                    requestActor(req).actorId,
                  reason: req.reason,
                  mode,
                },
              };
              await tx.insert(events).values(toEventRows([eventToInsert]));
              return toResult(requested, 0);
            }),
          catch: (cause) =>
            cause instanceof ApprovalError
              ? cause
              : new ApprovalError({ reason: "insert_failed", cause }),
        });

        return requested;
      });

    /**
     * The org-policy `"always"` bypass for admin access to a device the
     * requester doesn't own (`ElevationService`'s `adminAccessPolicy
     * === "always"` branch) — a deliberate skip of approval entirely,
     * independent of whatever `approval_mode:admin_access` happens to be
     * configured to. Forces the exact insert+event shape `request()` produces
     * for a *resolved* mode `"none"`, rather than resolving mode from
     * settings at all — see `autoApprove` above, which both share.
     */
    const requestAutoApproved = (
      req: ApprovalRequest,
    ): Effect.Effect<ApprovalResult, ApprovalError> => autoApprove(req, "none");

    const decide = (
      approvalId: string,
      orgId: string,
      personId: string,
      decision: ApprovalDecisionValue,
      reason?: string,
    ): Effect.Effect<ApprovalResult, ApprovalError> =>
      Effect.gen(function* () {
        const trimmedReason = reason?.trim();
        if (decision === "rejected" && !trimmedReason) {
          return yield* Effect.fail(new ApprovalError({ reason: "reason_required" }));
        }

        type Outcome =
          | { kind: "not_found" }
          | { kind: "already_decided" }
          | { kind: "duplicate_decision" }
          | { kind: "self_approval" }
          | { kind: "conflict_of_interest" }
          | { kind: "denied"; row: ApprovalRow; approverIds: string[] }
          | { kind: "granted"; row: ApprovalRow; approverIds: string[] }
          | { kind: "still_pending"; row: ApprovalRow; approverIds: string[] };

        const outcome = yield* Effect.tryPromise({
          try: (): Promise<Outcome> =>
            db.transaction(async (tx) => {
              // `FOR UPDATE` locks the row for the rest of this transaction,
              // so two concurrent `decide()` calls on the same approval
              // serialize instead of both reading "pending" and both
              // flipping status (e.g. double-granting on a single-approval
              // policy, or a duplicate `approval.granted` event).
              const [existing] = await tx
                .select()
                .from(approvals)
                .where(eq(approvals.id, approvalId))
                .for("update")
                .limit(1);
              // A different org's approval is `not_found`, not a separate
              // "denied" case — same reasoning as `getRow` above.
              if (!existing || existing.orgId !== orgId) return { kind: "not_found" };
              if (existing.status !== "pending") return { kind: "already_decided" };

              // Nobody decides their own request, in either direction.
              //
              // `docs/spec.md` §13 already says it — "A confirmation dialog is
              // self-approval and is not an approval" — and until this, nothing enforced
              // it. In `single` mode that made every approval-gated action self-serve:
              // request an `admin_access` elevation against a device you do not own,
              // approve it yourself, and the elevation is granted. Snapshot inspection
              // rests on exactly that elevation, so without this its gate would have been
              // a formality.
              //
              // Checked inside the transaction, against the locked row, rather than by
              // the caller — five call sites would each have had to remember, and the one
              // that forgot would be the hole.
              if (existing.requestedByPersonId === personId) return { kind: "self_approval" };

              // Nor a request about themselves (an offboarding of them), or about a device
              // they own (an install on it, a restore onto it, access to it). Whether the
              // decider may decide at all (approver or admin) is the handler's check; this one
              // needs the target, so it lives here with the locked row.
              if (existing.targetPersonId === personId) return { kind: "conflict_of_interest" };
              if (existing.targetDeviceId !== null) {
                const [target] = await tx
                  .select({ ownerPersonId: devices.ownerPersonId })
                  .from(devices)
                  .where(eq(devices.id, existing.targetDeviceId))
                  .limit(1);
                if (target?.ownerPersonId === personId) return { kind: "conflict_of_interest" };
              }

              const [duplicate] = await tx
                .select({ id: approvalDecisions.id })
                .from(approvalDecisions)
                .where(
                  and(
                    eq(approvalDecisions.approvalId, approvalId),
                    eq(approvalDecisions.personId, personId),
                  ),
                )
                .limit(1);
              if (duplicate) return { kind: "duplicate_decision" };

              await tx.insert(approvalDecisions).values({ approvalId, personId, decision });

              if (decision === "rejected") {
                if (!trimmedReason) throw new Error("unreachable: reason already validated above");
                const [updated] = await tx
                  .update(approvals)
                  .set({ status: "rejected", decidedAt: new Date() })
                  .where(eq(approvals.id, approvalId))
                  .returning();
                if (!updated) throw new Error("approvals update returned no row");

                // Denials are evidence — always emit, never silently drop,
                // and committed atomically with the status flip above.
                await tx.insert(events).values(
                  toEventRows([
                    {
                      ...baseEnvelope(updated, "person", personId, ulid()),
                      type: "approval.denied",
                      payload: {
                        approverIds: [personId],
                        actionType: updated.actionType,
                        reason: trimmedReason,
                      },
                    },
                  ]),
                );
                return { kind: "denied", row: updated, approverIds: [personId] };
              }

              const approvedRows = await tx
                .select({ personId: approvalDecisions.personId })
                .from(approvalDecisions)
                .where(
                  and(
                    eq(approvalDecisions.approvalId, approvalId),
                    eq(approvalDecisions.decision, "approved"),
                  ),
                );
              const approverIds = approvedRows.map((r) => r.personId);

              if (approverIds.length >= existing.requiredApprovals) {
                const [updated] = await tx
                  .update(approvals)
                  .set({ status: "approved", decidedAt: new Date() })
                  .where(eq(approvals.id, approvalId))
                  .returning();
                if (!updated) throw new Error("approvals update returned no row");

                await tx.insert(events).values(
                  toEventRows([
                    {
                      ...baseEnvelope(updated, "person", personId, ulid()),
                      type: "approval.granted",
                      payload: { approverIds, actionType: updated.actionType },
                    },
                  ]),
                );
                return { kind: "granted", row: updated, approverIds };
              }

              return { kind: "still_pending", row: existing, approverIds };
            }),
          catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
        });

        if (outcome.kind === "not_found") {
          return yield* Effect.fail(new ApprovalError({ reason: "not_found" }));
        }
        if (outcome.kind === "already_decided") {
          return yield* Effect.fail(new ApprovalError({ reason: "already_decided" }));
        }
        if (outcome.kind === "duplicate_decision") {
          return yield* Effect.fail(new ApprovalError({ reason: "duplicate_decision" }));
        }
        if (outcome.kind === "self_approval") {
          return yield* Effect.fail(new ApprovalError({ reason: "self_approval" }));
        }
        if (outcome.kind === "conflict_of_interest") {
          return yield* Effect.fail(new ApprovalError({ reason: "conflict_of_interest" }));
        }

        if (outcome.kind === "denied") {
          // The `approval.denied` event was already inserted atomically
          // with the status flip inside the transaction above.
          return toResult(outcome.row, 0);
        }

        if (outcome.kind === "granted") {
          // Likewise `approval.granted` — inserted alongside the flip.
          return toResult(outcome.row, outcome.approverIds.length);
        }

        // still_pending: a real recorded decision by an identified person,
        // just not (yet) enough to cross the required-approvals threshold.
        return toResult(outcome.row, outcome.approverIds.length);
      });

    const status = (
      approvalId: string,
      orgId: string,
    ): Effect.Effect<ApprovalResult, ApprovalError> =>
      Effect.gen(function* () {
        const row = yield* getRow(approvalId, orgId);
        const approverIds = yield* countApproved(approvalId);
        return toResult(row, approverIds.length);
      });

    const list = (params: ListApprovalsParams): Effect.Effect<ListApprovalsResult, ApprovalError> =>
      Effect.gen(function* () {
        const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
        const cursor = params.cursor ? decodeCursor(params.cursor) : null;

        // `created_at` is a `timestamptz` — Postgres keeps microsecond precision, but
        // a JS `Date` (and therefore `encodeCursor`'s `toISOString()`) can only hold
        // milliseconds. Comparing the raw column against a cursor built from a `Date`
        // silently drops rows: any two approvals created within the same millisecond
        // (plausible — bulk actions, concurrent requests; not a contrived edge case)
        // fail both the `lt` and the tie-break `eq` once the cursor lands between
        // them, since the DB value has microseconds the cursor's `Date` never could.
        // Truncating consistently here — in both `ORDER BY` and the cursor condition
        // below — keeps ordering and paging self-consistent: ties within a millisecond
        // are broken by `id` alone, never by a precision this API can't round-trip.
        const createdAtMs = sql`date_trunc('milliseconds', ${approvals.createdAt})`;

        const conditions: SQL[] = [eq(approvals.orgId, params.orgId)];
        if (params.status) conditions.push(eq(approvals.status, params.status));
        if (params.requestedByPersonId) {
          conditions.push(eq(approvals.requestedByPersonId, params.requestedByPersonId));
        }
        if (cursor) {
          // Bound as an explicitly-cast string, not a raw `Date` — postgres-js's
          // parameter binder only knows how to serialize a `Date` when Drizzle
          // attaches a typed column to the parameter (as it does for a plain
          // `approvals.createdAt` comparison); a bare `sql` fragment like
          // `createdAtMs` carries no such column, so a `Date` bound against it
          // crashes at the wire level instead of comparing.
          const cursorCreatedAt = sql`${cursor.createdAt.toISOString()}::timestamptz`;
          const cursorCondition = or(
            lt(createdAtMs, cursorCreatedAt),
            and(eq(createdAtMs, cursorCreatedAt), lt(approvals.id, cursor.id)),
          );
          if (cursorCondition) conditions.push(cursorCondition);
        }

        const rows = yield* Effect.tryPromise({
          try: () =>
            db
              .select()
              .from(approvals)
              .where(conditions.length > 0 ? and(...conditions) : undefined)
              .orderBy(desc(createdAtMs), desc(approvals.id))
              .limit(limit + 1),
          catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
        });

        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;

        const approvedDecisions =
          page.length === 0
            ? []
            : yield* Effect.tryPromise({
                try: () =>
                  db
                    .select({
                      approvalId: approvalDecisions.approvalId,
                      personId: approvalDecisions.personId,
                    })
                    .from(approvalDecisions)
                    .where(
                      and(
                        eq(approvalDecisions.decision, "approved"),
                        inArray(
                          approvalDecisions.approvalId,
                          page.map((row) => row.id),
                        ),
                      ),
                    ),
                catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
              });

        const approvedCountByApproval = new Map<string, number>();
        for (const decision of approvedDecisions) {
          approvedCountByApproval.set(
            decision.approvalId,
            (approvedCountByApproval.get(decision.approvalId) ?? 0) + 1,
          );
        }

        const items = page.map((row) => toResult(row, approvedCountByApproval.get(row.id) ?? 0));
        const last = page[page.length - 1];
        const nextCursor = hasMore && last ? encodeCursor(last) : null;

        return { items, nextCursor, hasMore };
      });

    return { request, decide, status, list, requestAutoApproved } as const;
  }),
}) {}

/**
 * Sweeps `pending` approvals past their `expiresAt` to `expired`, emitting
 * `approval.expired` for each. A plain exported Effect rather than a service
 * method — callable from a future cron/scheduler, not wired to run
 * automatically in this unit.
 */
export const expireOverdueApprovals: Effect.Effect<number, ApprovalError, Db> = Effect.gen(
  function* () {
    const db = yield* Db;
    const now = new Date();

    // One transaction for the whole sweep: the status flips and their
    // `approval.expired` events commit together, and all events are batched
    // into a single insert rather than one round-trip per expired row.
    const overdue = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          const rows = await tx
            .update(approvals)
            .set({ status: "expired" })
            .where(and(eq(approvals.status, "pending"), lt(approvals.expiresAt, now)))
            .returning();

          if (rows.length > 0) {
            const eventsToInsert: DomainEvent[] = rows.map((row) => ({
              ...baseEnvelope(row, "system", SYSTEM_ACTOR_ID, ulid()),
              type: "approval.expired",
              payload: { actionType: row.actionType },
            }));
            await tx.insert(events).values(toEventRows(eventsToInsert));
          }

          return rows;
        }),
      catch: (cause) => new ApprovalError({ reason: "query_failed", cause }),
    });

    return overdue.length;
  },
);
