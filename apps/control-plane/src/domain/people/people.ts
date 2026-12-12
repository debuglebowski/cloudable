import type * as schema from "@cloudable/schema";
import { authSession, authUser, people } from "@cloudable/schema";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Data, Effect, Schema } from "effect";
import { Db } from "../../db/layer";
import { type PersonActiveChange, changeActiveInTransaction } from "./active";

type DbHandle = PostgresJsDatabase<typeof schema>;

/**
 * Real backend for the People page — People is top-level and
 * fully editable when SCIM is absent. Deliberately mirrors
 * `apps/console/src/api/people.ts`'s mock operations exactly —
 * `addPerson`/`updatePerson`/`setPersonActive` — since that mock was
 * written against the real `people` table's actual columns from the start,
 * just without anything real behind it yet.
 *
 * For a `source: "scim"` row the fields SCIM syncs (email, name, active) are
 * read-only here: changing one answers 409, not a silent no-op. Role and the
 * approver flag stay Cloudable's own. See `docs/access.md`, "SCIM".
 */

export type PersonRow = typeof people.$inferSelect;

// Schema.TaggedError, not Data.TaggedError — these travel over HTTP via
// `.addError()` in routes/people.ts, which needs a schema-encodable error.
export class PersonNotFoundError extends Schema.TaggedError<PersonNotFoundError>()(
  "PersonNotFoundError",
  { personId: Schema.String },
) {}

/** The person is synced over SCIM, and the change is to a field the identity provider owns. */
export class PersonNotManuallyManagedError extends Schema.TaggedError<PersonNotManuallyManagedError>()(
  "PersonNotManuallyManagedError",
  { personId: Schema.String, message: Schema.String },
) {}

const managedBySCIM = (personId: string) =>
  new PersonNotManuallyManagedError({
    personId,
    message: "Managed by your identity provider (SCIM)",
  });

export class PersonAlreadyExistsError extends Schema.TaggedError<PersonAlreadyExistsError>()(
  "PersonAlreadyExistsError",
  { email: Schema.String },
) {}

// Never crosses HTTP (always Effect.die'd in the handler) — plain Data.TaggedError is fine.
export class PeopleDbError extends Data.TaggedError("PeopleDbError")<{
  reason: string;
  cause?: unknown;
}> {}

const dbTry = <A>(thunk: () => Promise<A>, reason: string): Effect.Effect<A, PeopleDbError> =>
  Effect.tryPromise({ try: thunk, catch: (cause) => new PeopleDbError({ reason, cause }) });

/** The one person a request is already known to be — `CurrentUserTag.personId`
 * came from a verified credential, so this is a primary-key read, not a search.
 * Undefined only if the row went away between authentication and here. */
export const getPersonById = (
  id: string,
): Effect.Effect<PersonRow | undefined, PeopleDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* dbTry(
      () => db.select().from(people).where(eq(people.id, id)).limit(1),
      "get_person_failed",
    );
    return rows[0];
  });

export const listPeopleByOrg = (orgId: string): Effect.Effect<PersonRow[], PeopleDbError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* dbTry(
      () => db.select().from(people).where(eq(people.orgId, orgId)),
      "list_people_failed",
    );
  });

// `orgId` scopes the lookup to that org — a person belonging to a
// DIFFERENT org resolves to the same `PersonNotFoundError` as one that
// doesn't exist, same non-leaking posture as everywhere else in this
// build (see e.g. `DeviceService.fetchDevice`).
const findById = (
  db: DbHandle,
  personId: string,
  orgId: string,
): Effect.Effect<PersonRow, PeopleDbError | PersonNotFoundError> =>
  Effect.gen(function* () {
    const rows = yield* dbTry(
      () => db.select().from(people).where(eq(people.id, personId)).limit(1),
      "find_person_failed",
    );
    const row = rows[0];
    if (!row || row.orgId !== orgId)
      return yield* Effect.fail(new PersonNotFoundError({ personId }));
    return row;
  });

export interface CreatePersonInput {
  orgId: string;
  email: string;
  role: string;
}

export const createPerson = (
  input: CreatePersonInput,
): Effect.Effect<PersonRow, PeopleDbError | PersonAlreadyExistsError, Db> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const normalizedEmail = input.email.trim().toLowerCase();

    const existing = yield* dbTry(
      () =>
        db
          .select({ id: people.id })
          .from(people)
          .where(
            and(eq(people.orgId, input.orgId), sql`lower(${people.email}) = ${normalizedEmail}`),
          )
          .limit(1),
      "check_existing_person_failed",
    );
    if (existing.length > 0) {
      return yield* Effect.fail(new PersonAlreadyExistsError({ email: input.email }));
    }

    const rows = yield* dbTry(
      () =>
        db
          .insert(people)
          .values({
            orgId: input.orgId,
            email: input.email.trim(),
            role: input.role,
            source: "manual",
            active: true,
          })
          .returning(),
      "create_person_failed",
    );
    const row = rows[0];
    if (!row) return yield* Effect.fail(new PeopleDbError({ reason: "insert_returned_no_row" }));
    return row;
  });

export interface UpdatePersonInput {
  personId: string;
  orgId: string;
  email?: string | undefined;
  role?: string | undefined;
  approver?: boolean | undefined;
  syncedFieldProvided?: boolean;
}

export const updatePerson = (
  input: UpdatePersonInput,
): Effect.Effect<
  PersonRow,
  PeopleDbError | PersonNotFoundError | PersonNotManuallyManagedError,
  Db
> =>
  Effect.gen(function* () {
    const db = yield* Db;
    const existing = yield* findById(db, input.personId, input.orgId);
    // Email comes from the identity provider for a SCIM person. SCIM does not send roles, so
    // role and the approver flag stay editable here for everyone.
    // An `idp` person was added by their first sign-in, not synced: nothing else manages them.
    if (
      existing.source === "scim" &&
      (input.syncedFieldProvided ||
        (input.email !== undefined && input.email.trim() !== existing.email))
    ) {
      return yield* Effect.fail(managedBySCIM(input.personId));
    }

    const nextEmail = input.email?.trim();
    const emailChanges = nextEmail !== undefined && nextEmail !== existing.email;
    if (!emailChanges && input.role === undefined && input.approver === undefined) return existing;

    // One transaction: an email change and the end of every credential issued under the old
    // email commit together, or not at all. Without the revocation, whoever signed in as the old
    // address would stay signed in as this person (the auth middleware resolves a console
    // session by email, a CLI token by person id). Deleting the sessions ends them now;
    // `credentialsRevokedAt` also refuses any CLI token and any session read from a cookie cache.
    const rows = yield* dbTry(
      () =>
        db.transaction(async (tx) => {
          const updated = await tx
            .update(people)
            .set({
              ...(emailChanges ? { email: nextEmail, credentialsRevokedAt: new Date() } : {}),
              ...(input.role !== undefined ? { role: input.role } : {}),
              ...(input.approver !== undefined ? { approver: input.approver } : {}),
            })
            .where(
              and(
                eq(people.id, input.personId),
                emailChanges ? ne(people.source, "scim") : undefined,
              ),
            )
            .returning();
          if (emailChanges && updated.length > 0) {
            const oldUsers = tx
              .select({ id: authUser.id })
              .from(authUser)
              .where(sql`lower(${authUser.email}) = ${existing.email.toLowerCase()}`);
            await tx.delete(authSession).where(inArray(authSession.userId, oldUsers));
          }
          return updated;
        }),
      "update_person_failed",
    );
    const row = rows[0];
    if (!row && emailChanges) {
      const current = yield* findById(db, input.personId, input.orgId);
      if (current.source === "scim") return yield* Effect.fail(managedBySCIM(input.personId));
    }
    if (!row) return yield* Effect.fail(new PersonNotFoundError({ personId: input.personId }));
    return row;
  });

export interface SetPersonActiveInput {
  personId: string;
  orgId: string;
  active: boolean;
}

/**
 * An admin's deactivation or reactivation. Writes the change only: the caller records it and
 * ends live sessions with `recordActiveChange` (`./active`).
 */
export const setPersonActive = (
  input: SetPersonActiveInput,
): Effect.Effect<
  PersonActiveChange,
  PeopleDbError | PersonNotFoundError | PersonNotManuallyManagedError,
  Db
> =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          const [existing] = await tx
            .select()
            .from(people)
            .where(and(eq(people.id, input.personId), eq(people.orgId, input.orgId)))
            .for("update")
            .limit(1);
          if (!existing) throw new PersonNotFoundError({ personId: input.personId });
          if (existing.source === "scim") throw managedBySCIM(input.personId);
          return changeActiveInTransaction(
            tx,
            existing,
            input.active,
            "person deactivated by an admin",
          );
        }),
      catch: (cause) =>
        cause instanceof PersonNotFoundError || cause instanceof PersonNotManuallyManagedError
          ? cause
          : new PeopleDbError({ reason: "set_person_active_failed", cause }),
    });
  });
