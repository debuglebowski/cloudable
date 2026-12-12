// ---------------------------------------------------------------------------
// SCIM 2.0 Users, as Microsoft Entra ID provisions them. See `docs/access.md`,
// "SCIM provisioning".
//
// A SCIM User is a person. The identity provider owns three things about a
// person it syncs: email, name and whether they are active. Role and the
// approver flag stay Cloudable's own: SCIM never sets them.
//
// - Create: a new person, `source: "scim"`, role member. If someone with that
//   email is already in the org (added by hand, or by their first sign-in),
//   SCIM takes them over instead (`person.scim_linked`). Any later write to a
//   person SCIM found by filter does the same.
// - Deactivate (`active` false, or DELETE): the person is signed out
//   everywhere, and offboarding of their devices is requested through the
//   same approval-gated action an admin starts. Nobody is ever deleted.
// - Reactivate: they can sign in again. Archived devices stay archived.
//
// Every change is recorded with the identity provider as actor: actor type
// `idp`, actor id `scim:<token id>`.
// ---------------------------------------------------------------------------
import type { DomainEvent } from "@cloudable/events";
import { events, authSession, authUser, devices, orgs, people } from "@cloudable/schema";
import { and, asc, count, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { Data, Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { exportSecurityAuditRecords } from "../../logging/security-audit";
import { ApprovalError, type ApprovalService } from "../../services/ApprovalService";
import { type EventBus, toEventRows } from "../../services/EventBus";
import type { ProvisioningServiceTag } from "../../services/ProvisioningService";
import type { TunnelRelay } from "../../tunnel/relay";
import { buildEvent } from "../build-event";
import type { CertificateRevokerTag } from "../offboarding/CertificateRevoker";
import type { DeviceArchiverTag } from "../offboarding/DeviceArchiver";
import type { OffboardingRepoTag } from "../offboarding/OffboardingRepo";
import type { SessionTerminatorTag } from "../offboarding/SessionTerminator";
import { requestOffboarding } from "../offboarding/offboardPerson";
import { activeChangeEvents, changeActiveInTransaction, endPersonSessions } from "../people/active";
import type { PersonRow } from "../people/people";
import type { ScimCaller } from "./tokens";

export type ScimErrorType =
  | "invalidFilter"
  | "invalidSyntax"
  | "invalidValue"
  | "uniqueness"
  | "noTarget"
  | null;

/** A SCIM error response: HTTP status, SCIM `scimType`, and a plain sentence. */
export class ScimError extends Data.TaggedError("ScimError")<{
  status: number;
  scimType: ScimErrorType;
  detail: string;
}> {}

export class ScimDbError extends Data.TaggedError("ScimDbError")<{
  reason: string;
  cause?: unknown;
}> {}

const dbTry = <A>(reason: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ScimDbError({ reason, cause }) });

const badValue = (detail: string) =>
  new ScimError({ status: 400, scimType: "invalidValue", detail });
const notFound = (id: string) =>
  new ScimError({ status: 404, scimType: null, detail: `User ${id} not found.` });
const taken = (detail: string) => new ScimError({ status: 409, scimType: "uniqueness", detail });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";

/** What a SCIM request says about a person. Undefined means "not sent, leave as is". */
export interface ScimUserFields {
  userName?: string | undefined;
  email?: string | undefined;
  /** Null clears it. */
  displayName?: string | null | undefined;
  externalId?: string | undefined;
  active?: boolean | undefined;
}

export const scimActor = (caller: ScimCaller) => ({
  actorType: "idp" as const,
  actorId: `scim:${caller.tokenId}`,
});

// --- Reading a SCIM request ---------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Entra sends booleans as the strings "True" and "False" unless told otherwise. */
export const parseBoolean = (value: unknown): boolean => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  throw badValue(`"active" must be true or false, not ${JSON.stringify(value)}.`);
};

const parseString = (attribute: string, value: unknown): string => {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  throw badValue(`"${attribute}" must be a non-empty string.`);
};

/** The email out of a SCIM `emails` array: the primary one, else the work one, else the first. */
const emailFrom = (value: unknown): string | undefined => {
  const list = Array.isArray(value) ? value : [value];
  const entries = list.filter(isRecord).filter((e) => typeof e.value === "string" && e.value);
  const pick =
    entries.find((e) => e.primary === true || e.primary === "True" || e.primary === "true") ??
    entries.find((e) => typeof e.type === "string" && e.type.toLowerCase() === "work") ??
    entries[0];
  return typeof pick?.value === "string" ? pick.value.trim() : undefined;
};

const nameFrom = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  if (typeof value.formatted === "string" && value.formatted.trim()) return value.formatted.trim();
  const parts = [value.givenName, value.familyName].filter(
    (p): p is string => typeof p === "string" && p.trim() !== "",
  );
  return parts.length > 0 ? parts.join(" ") : undefined;
};

/** A full User from a POST or PUT body. */
export const readUserResource = (body: unknown): ScimUserFields => {
  if (!isRecord(body)) {
    throw new ScimError({ status: 400, scimType: "invalidSyntax", detail: "Expected a User." });
  }
  const userName = parseString("userName", body.userName);
  const email = emailFrom(body.emails) ?? (userName.includes("@") ? userName : undefined);
  if (email === undefined) {
    throw badValue("The user needs an email: send emails, or a userName that is an email.");
  }
  const displayName =
    typeof body.displayName === "string" && body.displayName.trim()
      ? body.displayName.trim()
      : (nameFrom(body.name) ?? null);
  return {
    userName,
    email,
    displayName,
    ...(body.externalId !== undefined && body.externalId !== null
      ? { externalId: parseString("externalId", body.externalId) }
      : {}),
    ...(body.active !== undefined ? { active: parseBoolean(body.active) } : {}),
  };
};

/** `emails[type eq "work"].value`, `emails.value`, `emails` and the like. */
const EMAIL_PATH = /^emails(\[[^\]]*\])?(\.value)?$/i;

/** One PATCH operation's effect on `fields`. Unknown attributes are ignored, as Entra expects. */
const applyPatchPath = (
  fields: ScimUserFields,
  op: "add" | "replace" | "remove",
  path: string,
  value: unknown,
): void => {
  const attribute = path.trim().replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/i, "");
  const lower = attribute.toLowerCase();
  if (op === "remove") {
    // The only synced field that may go empty. An email, a user name and `active` always exist.
    if (lower === "displayname" || lower === "name" || lower === "name.formatted") {
      fields.displayName = null;
    }
    return;
  }
  if (lower === "active") fields.active = parseBoolean(value);
  else if (lower === "username") fields.userName = parseString("userName", value);
  else if (lower === "externalid") fields.externalId = parseString("externalId", value);
  else if (lower === "displayname") fields.displayName = parseString("displayName", value);
  else if (lower === "name.formatted") fields.displayName ??= parseString("name", value);
  else if (lower === "name") {
    const name = nameFrom(value);
    if (name !== undefined) fields.displayName ??= name;
  } else if (EMAIL_PATH.test(attribute)) {
    const email = typeof value === "string" ? value.trim() : emailFrom(value);
    if (email) fields.email = email;
  }
};

/** What a PATCH body asks for. Operation names are case-insensitive: Entra sends "Replace". */
export const readPatch = (body: unknown): ScimUserFields => {
  const operations = isRecord(body) ? body.Operations : undefined;
  if (!Array.isArray(operations)) {
    throw new ScimError({
      status: 400,
      scimType: "invalidSyntax",
      detail: "Expected a PatchOp with Operations.",
    });
  }
  const fields: ScimUserFields = {};
  for (const operation of operations) {
    if (!isRecord(operation) || typeof operation.op !== "string") {
      throw new ScimError({
        status: 400,
        scimType: "invalidSyntax",
        detail: "Each operation needs an op.",
      });
    }
    const op = operation.op.toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") {
      throw new ScimError({
        status: 400,
        scimType: "invalidSyntax",
        detail: `Unknown operation "${operation.op}".`,
      });
    }
    if (typeof operation.path === "string" && operation.path.trim() !== "") {
      applyPatchPath(fields, op, operation.path, operation.value);
    } else if (isRecord(operation.value)) {
      // No path: the value holds attribute names, or paths, as keys.
      for (const [key, value] of Object.entries(operation.value)) {
        applyPatchPath(fields, op, key, value);
      }
    }
  }
  return fields;
};

/** `userName eq "x"` or `externalId eq "x"`, the only filters Entra sends. */
export type ScimFilter = { attribute: "userName" | "externalId"; value: string };

export const readFilter = (filter: string | undefined): ScimFilter | null => {
  if (filter === undefined || filter.trim() === "") return null;
  const match = /^\s*(userName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match?.[1] || match[2] === undefined) {
    throw new ScimError({
      status: 400,
      scimType: "invalidFilter",
      detail: 'Only `userName eq "..."` and `externalId eq "..."` filters are supported.',
    });
  }
  const value = match[2].replace(/\\(.)/g, "$1");
  return {
    attribute: match[1].toLowerCase() === "username" ? "userName" : "externalId",
    value,
  };
};

// --- Writing a SCIM response --------------------------------------------------------------------

export const toUserResource = (row: PersonRow, baseUrl: string) => ({
  schemas: [USER_SCHEMA],
  id: row.id,
  ...(row.externalId !== null ? { externalId: row.externalId } : {}),
  userName: row.scimUserName ?? row.email,
  ...(row.displayName !== null
    ? { displayName: row.displayName, name: { formatted: row.displayName } }
    : {}),
  emails: [{ value: row.email, type: "work", primary: true }],
  active: row.active,
  meta: {
    resourceType: "User",
    created: row.createdAt.toISOString(),
    location: `${baseUrl}/Users/${row.id}`,
  },
});

// --- Reads --------------------------------------------------------------------------------------

export const listUsers = (
  orgId: string,
  filter: ScimFilter | null,
  startIndex: number,
  countAsked: number,
): Effect.Effect<{ total: number; rows: PersonRow[] }, ScimDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const match =
      filter === null
        ? undefined
        : filter.attribute === "externalId"
          ? eq(people.externalId, filter.value)
          : matchesUserName(filter.value);
    const where = and(eq(people.orgId, orgId), match);
    const [totals] = yield* dbTry("counting scim users", () =>
      db.select({ total: count() }).from(people).where(where),
    );
    const rows =
      countAsked === 0
        ? []
        : yield* dbTry("listing scim users", () =>
            db
              .select()
              .from(people)
              .where(where)
              .orderBy(asc(people.createdAt), asc(people.id))
              .offset(startIndex - 1)
              .limit(countAsked),
          );
    return { total: totals?.total ?? 0, rows };
  });

const findInOrg = (orgId: string, id: string) =>
  Effect.gen(function* () {
    if (!UUID.test(id)) return yield* Effect.fail(notFound(id));
    const db = yield* Db;
    const [row] = yield* dbTry("reading scim user", () =>
      db
        .select()
        .from(people)
        .where(and(eq(people.id, id), eq(people.orgId, orgId)))
        .limit(1),
    );
    if (!row) return yield* Effect.fail(notFound(id));
    return row;
  });

export const getUser = (orgId: string, id: string) => findInOrg(orgId, id);

// --- Writes -------------------------------------------------------------------------------------

type OffboardingServices =
  | ApprovalService
  | OffboardingRepoTag
  | CertificateRevokerTag
  | DeviceArchiverTag
  | SessionTerminatorTag
  | ProvisioningServiceTag;

export type ScimWriteServices = Db | EventBus | TunnelRelay | OffboardingServices;

const matchesUserName = (name: string) =>
  sql`lower(coalesce(${people.scimUserName}, ${people.email})) = ${name.toLowerCase()}`;
const deactivationReason = "person deactivated in the identity provider (SCIM)";
type Transaction = Parameters<Parameters<Db["Type"]["transaction"]>[0]>[0];

/** Record the offboarding request before acknowledging the directory update. */
const requestOffboardingIfNeeded = (row: PersonRow, caller: ScimCaller) =>
  Effect.gen(function* () {
    if (row.deactivatedAt === null) return;
    const db = yield* Db;
    const [owned] = yield* dbTry("finding an owned device", () =>
      db
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.orgId, row.orgId),
            eq(devices.ownerPersonId, row.id),
            notInArray(devices.state, ["archived_restorable", "archived_expired"]),
          ),
        )
        .limit(1),
    );
    if (!owned) return;
    yield* requestOffboarding(
      row.id,
      { kind: "idp", actorId: scimActor(caller).actorId, deactivatedAt: row.deactivatedAt },
      "Deactivated in the identity provider (SCIM).",
    ).pipe(
      Effect.catchAll((error) =>
        error.cause instanceof ApprovalError && error.cause.reason === "request_superseded"
          ? Effect.void
          : Effect.fail(new ScimDbError({ reason: "requesting offboarding", cause: error })),
      ),
    );
  });

/** Commit the synced fields, credential changes and audit events together. */
const writeUser = (
  caller: ScimCaller,
  active: boolean | undefined,
  mutate: (
    tx: Transaction,
    batch: DomainEvent[],
    base: ReturnType<typeof scimActor> & {
      orgId: string;
      deviceId: null;
      correlationId: string;
    },
  ) => Promise<PersonRow>,
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const actor = scimActor(caller);
    const correlationId = ulid();
    const base = { orgId: caller.orgId, deviceId: null, correlationId, ...actor } as const;
    const { change, audit } = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          // Serialize matching and linking within the org, including concurrent creates.
          await tx
            .select({ id: orgs.id })
            .from(orgs)
            .where(eq(orgs.id, caller.orgId))
            .for("no key update");
          const batch: DomainEvent[] = [];
          const row = await mutate(tx, batch, base);
          const change = await changeActiveInTransaction(
            tx,
            row,
            active ?? row.active,
            deactivationReason,
          );
          batch.push(...activeChangeEvents(change, actor, correlationId, deactivationReason));
          const audit = toEventRows(batch);
          if (audit.length > 0) await tx.insert(events).values(audit);
          return { change, audit };
        }),
      catch: (cause) => {
        if (cause instanceof ScimError) return cause;
        if (isUniqueViolation(cause)) return taken("A user already has these attributes.");
        return new ScimDbError({ reason: "writing scim user", cause });
      },
    });
    exportSecurityAuditRecords(audit);
    yield* endPersonSessions(change, actor);
    if (active === false) yield* requestOffboardingIfNeeded(change.row, caller);
    return change.row;
  });

const isUniqueViolation = (cause: unknown) =>
  isRecord(cause) &&
  (cause.code === "23505" || (isRecord(cause.cause) && cause.cause.code === "23505"));

const ensureUserNameAvailable = async (
  tx: Transaction,
  orgId: string,
  name: string,
  personId?: string,
) => {
  const [clash] = await tx
    .select({ id: people.id })
    .from(people)
    .where(
      and(
        eq(people.orgId, orgId),
        matchesUserName(name),
        personId === undefined ? undefined : ne(people.id, personId),
      ),
    )
    .limit(1);
  if (clash) throw taken(`A user with userName ${name} exists.`);
};

type WriteUserMutation = Parameters<typeof writeUser>[2];

const applyFields = async (
  existing: PersonRow,
  fields: ScimUserFields,
  tx: Transaction,
  batch: Parameters<WriteUserMutation>[1],
  base: Parameters<WriteUserMutation>[2],
) => {
  const email = fields.email ?? existing.email;
  const emailChanges = email !== existing.email;
  if (emailChanges && email.toLowerCase() !== existing.email.toLowerCase()) {
    const [clash] = await tx
      .select({ id: people.id })
      .from(people)
      .where(sql`lower(${people.email}) = ${email.toLowerCase()}`)
      .limit(1);
    if (clash) throw taken(`${email} is already in use.`);
  }
  const externalId = fields.externalId ?? existing.externalId;
  const userName = fields.userName ?? existing.scimUserName ?? existing.email;
  if (fields.userName !== undefined || existing.scimUserName === null) {
    await ensureUserNameAvailable(tx, existing.orgId, userName, existing.id);
  }
  const displayName = fields.displayName === undefined ? existing.displayName : fields.displayName;
  const [updated] = await tx
    .update(people)
    .set({
      source: "scim",
      externalId,
      scimUserName: userName,
      displayName,
      ...(emailChanges ? { email, credentialsRevokedAt: new Date() } : {}),
    })
    .where(eq(people.id, existing.id))
    .returning();
  if (!updated) throw notFound(existing.id);

  if (existing.source !== "scim" || externalId !== existing.externalId) {
    batch.push(
      buildEvent("person.scim_linked", {
        ...base,
        payload: {
          personId: existing.id,
          externalId,
          previousSource: existing.source,
          previousExternalId: existing.externalId,
        },
      }),
    );
  }
  if (emailChanges) {
    const oldUsers = tx
      .select({ id: authUser.id })
      .from(authUser)
      .where(sql`lower(${authUser.email}) = ${existing.email.toLowerCase()}`);
    await tx.delete(authSession).where(inArray(authSession.userId, oldUsers));
    batch.push(
      buildEvent("person.email_changed", {
        ...base,
        payload: { personId: existing.id, previous: existing.email, current: email },
      }),
    );
  }
  if (displayName !== existing.displayName) {
    batch.push(
      buildEvent("person.name_changed", {
        ...base,
        payload: { personId: existing.id, previous: existing.displayName, current: displayName },
      }),
    );
  }
  return updated;
};

export const createUser = (caller: ScimCaller, fields: ScimUserFields) =>
  writeUser(caller, fields.active, async (tx, batch, base) => {
    const { email, externalId, displayName } = fields;
    if (email === undefined) throw badValue("The user needs an email.");
    const userName = fields.userName ?? email;
    const [byEmail] = await tx
      .select()
      .from(people)
      .where(sql`lower(${people.email}) = ${email.toLowerCase()}`)
      .limit(1);
    if (byEmail && byEmail.orgId !== caller.orgId) throw taken(`${email} is already in use.`);
    if (byEmail) {
      if (byEmail.source === "scim") throw taken(`${email} is already linked to a SCIM user.`);
      const [existing] = await tx
        .select()
        .from(people)
        .where(eq(people.id, byEmail.id))
        .for("update")
        .limit(1);
      if (!existing) throw notFound(byEmail.id);
      return applyFields(existing, fields, tx, batch, base);
    }
    await ensureUserNameAvailable(tx, caller.orgId, userName);
    const [row] = await tx
      .insert(people)
      .values({
        orgId: caller.orgId,
        email,
        source: "scim",
        role: "member",
        externalId: externalId ?? null,
        scimUserName: userName,
        displayName: displayName ?? null,
      })
      .returning();
    if (!row) throw new Error("SCIM person insert returned no row");
    batch.push(
      buildEvent("person.added", {
        ...base,
        payload: {
          email,
          source: "scim",
          personId: row.id,
          role: row.role,
          approver: row.approver,
          ...(externalId !== undefined ? { externalId } : {}),
        },
      }),
    );
    return row;
  });

export const updateUser = (caller: ScimCaller, id: string, fields: ScimUserFields) =>
  writeUser(caller, fields.active, async (tx, batch, base) => {
    if (!UUID.test(id)) throw notFound(id);
    const [existing] = await tx
      .select()
      .from(people)
      .where(and(eq(people.id, id), eq(people.orgId, caller.orgId)))
      .for("update")
      .limit(1);
    if (!existing) throw notFound(id);
    return applyFields(existing, fields, tx, batch, base);
  });

/** DELETE deactivates the user, retaining their Cloudable record. */
export const deleteUser = (caller: ScimCaller, id: string) =>
  updateUser(caller, id, { active: false }).pipe(Effect.asVoid);
