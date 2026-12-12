import {
  canInstallAtPin,
  isInstallablePackageName,
  isValidDeclaredPackageName,
  packageAppliesToDeviceKind,
} from "@cloudable/contracts";
import type {
  PackageActionOp,
  PackageActionTrigger,
  PendingPackageActionView,
} from "@cloudable/contracts";
import { devicePackageActions, devices } from "@cloudable/schema";
import type * as schema from "@cloudable/schema";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Data, Effect } from "effect";

type DbHandle = PostgresJsDatabase<typeof schema>;

export class PackageActionError extends Data.TaggedError("PackageActionError")<{
  reason:
    | "invalid_package_name"
    | "baseline_package"
    | "already_pending"
    | "device_not_found"
    | "read_only_device"
    | "version_pin_not_installable"
    | "write_failed";
  message: string;
  cause?: unknown;
}> {}

/**
 * Whether this device can take an action for this package. A cloud device takes every
 * installable manager but Homebrew. A physical device (a Mac) takes Homebrew only
 * (`packageAppliesToDeviceKind`): Cloudable installs nothing else on a Mac, and a `mac:` app
 * has no source to install from. One check here, so a person's request, an approved install
 * and an *Ensure* setting are all refused the same way.
 *
 * Homebrew cannot install a chosen version, so an install of a pinned `brew:` entry is
 * refused too (`canInstallAtPin`). A removal ignores the pin.
 */
export const deviceKindError = (
  db: DbHandle,
  input: {
    deviceId: string;
    packageName: string;
    op: PackageActionOp;
    versionPin: string | null;
  },
): Effect.Effect<PackageActionError | null, PackageActionError> =>
  Effect.tryPromise({
    try: () =>
      db
        .select({ kind: devices.kind })
        .from(devices)
        .where(eq(devices.id, input.deviceId))
        .limit(1),
    catch: (cause) =>
      new PackageActionError({ reason: "write_failed", message: "reading the device", cause }),
  }).pipe(
    Effect.map(([row]) => {
      if (!row) return null;
      const kind = row.kind === "cloud" ? "cloud" : "physical";
      if (!packageAppliesToDeviceKind(input.packageName, kind)) {
        return kind === "physical"
          ? new PackageActionError({
              reason: "read_only_device",
              message: `This is a Mac. Cloudable installs and removes only Homebrew packages (brew:) on it, not "${input.packageName}".`,
            })
          : new PackageActionError({
              reason: "invalid_package_name",
              message: `"${input.packageName}" is for Macs. This is a cloud device.`,
            });
      }
      if (input.op === "install" && !canInstallAtPin(input.packageName, input.versionPin)) {
        return new PackageActionError({
          reason: "version_pin_not_installable",
          message: `"${input.packageName}" is pinned to ${input.versionPin}, and Homebrew installs only the current version. Remove the pin first.`,
        });
      }
      return null;
    }),
  );

/**
 * How long a collected action may go without a result before it is given up on.
 *
 * The clock starts when a poll hands the action to the agent, not when it was
 * requested: a device that is asleep or polling slowly has not failed at
 * anything. Five minutes is comfortably longer than any `apt-get install` on a
 * reasonable connection and short enough that a dead agent does not leave a
 * row spinning all day.
 *
 * Expiry never retries. The package may be half-installed, and silently
 * running the package manager again over an unknown state is not something to
 * do without a person asking.
 */
export const ACTION_EXPIRY_MS = 5 * 60 * 1000;

/**
 * The same, per manager. npm and pipx download and unpack; cargo compiles from
 * source; Nix may download a large closure. Each is a little longer than the
 * agent's own `timeout` for that manager (`INSTALL_TIMEOUT_SECONDS` in
 * `apps/agent/src/user-package-actions.ts`), so the agent always gets to say
 * what happened before the control plane gives up.
 */
const EXPIRY_MS_BY_MANAGER: Record<string, number> = {
  npm: 15 * 60 * 1000,
  pipx: 15 * 60 * 1000,
  cargo: 35 * 60 * 1000,
  nix: 35 * 60 * 1000,
  // `brew update` (up to 5 minutes) and then an install that may build from source (30).
  brew: 40 * 60 * 1000,
};

export const actionExpiryMs = (packageName: string): number =>
  EXPIRY_MS_BY_MANAGER[packageName.slice(0, Math.max(0, packageName.indexOf(":")))] ??
  ACTION_EXPIRY_MS;

/**
 * When each running action should be given up on. The agent runs one poll's
 * actions one after another, so an action handed out together with a cargo
 * build waits for it. Each action's deadline is therefore its batch's start
 * plus the expiry of everything up to and including it in the order they were
 * requested, not just its own expiry: otherwise an apt install queued behind a
 * twenty-minute compile would expire before it ever ran.
 */
export function expiredActionIds(rows: ReadonlyArray<ActionRow>, now: Date): string[] {
  const batches = new Map<number, ActionRow[]>();
  for (const row of rows) {
    if (row.status !== "running" || !row.startedAt) continue;
    const key = row.startedAt.getTime();
    batches.set(key, [...(batches.get(key) ?? []), row]);
  }
  const expired: string[] = [];
  for (const [start, batch] of batches) {
    let deadline = start;
    for (const row of [...batch].sort(
      (a, b) => a.requestedAt.getTime() - b.requestedAt.getTime(),
    )) {
      deadline += actionExpiryMs(row.packageName);
      if (now.getTime() > deadline) expired.push(row.id);
    }
  }
  return expired;
}

export type ActionRow = typeof devicePackageActions.$inferSelect;

const COLLECTABLE = ["pending"] as const;
/** Statuses that block a second request for the same package. */
const OUTSTANDING = ["pending", "running"] as const;

export const toActionView = (row: ActionRow): PendingPackageActionView => ({
  id: row.id,
  op: row.op,
  status: row.status,
  requestedAt: row.requestedAt.toISOString(),
  ...(row.trigger !== "person" ? { trigger: row.trigger } : {}),
  ...(row.failureReason ? { failureReason: row.failureReason } : {}),
});

/**
 * Records a request to install or uninstall one package, and bumps the
 * device's desired-state version so the agent's next poll is a 200 rather
 * than a 304.
 *
 * Validates the package name here as well as at the HTTP edge and again in the
 * agent. Three checks for one value looks redundant until you notice the agent
 * runs as root: this string ends up as an argument to the package manager, and
 * each layer can be reached without the one above it in a future refactor.
 *
 * Refuses a package that came with the image. Uninstalling `systemd` through a
 * button with no undo is not a capability worth having, and an install of
 * something already in the baseline is a no-op dressed up as an action.
 */
export const enqueuePackageAction = (
  db: DbHandle,
  input: {
    deviceId: string;
    orgId: string;
    packageName: string;
    op: PackageActionOp;
    versionPin: string | null;
    /** Null when an ensure setting caused this, not a person; `trigger` says which. */
    requestedByPersonId: string | null;
    trigger?: PackageActionTrigger | undefined;
    correlationId: string;
    isBaselinePackage: boolean;
  },
): Effect.Effect<ActionRow, PackageActionError> =>
  Effect.gen(function* () {
    if (
      !isValidDeclaredPackageName(input.packageName) ||
      !isInstallablePackageName(input.packageName)
    ) {
      return yield* Effect.fail(
        new PackageActionError({
          reason: "invalid_package_name",
          message: `"${input.packageName}" is not a valid package name.`,
        }),
      );
    }

    const wrongKind = yield* deviceKindError(db, input);
    if (wrongKind) return yield* Effect.fail(wrongKind);

    if (input.isBaselinePackage) {
      return yield* Effect.fail(
        new PackageActionError({
          reason: "baseline_package",
          message: `"${input.packageName}" came with this device's image and cannot be installed or removed from here.`,
        }),
      );
    }

    const outstanding = yield* Effect.tryPromise({
      try: () =>
        db
          .select({ id: devicePackageActions.id })
          .from(devicePackageActions)
          .where(
            and(
              eq(devicePackageActions.deviceId, input.deviceId),
              eq(devicePackageActions.packageName, input.packageName),
              inArray(devicePackageActions.status, [...OUTSTANDING]),
            ),
          )
          .limit(1),
      catch: (cause) =>
        new PackageActionError({
          reason: "write_failed",
          message: "checking for a pending action",
          cause,
        }),
    });

    if (outstanding.length > 0) {
      return yield* Effect.fail(
        new PackageActionError({
          reason: "already_pending",
          message: `"${input.packageName}" already has an action waiting on this device.`,
        }),
      );
    }

    const rows = yield* Effect.tryPromise({
      try: () =>
        db.transaction(async (tx) => {
          const inserted = await tx
            .insert(devicePackageActions)
            .values({
              deviceId: input.deviceId,
              packageName: input.packageName,
              op: input.op,
              versionPin: input.versionPin,
              requestedByPersonId: input.requestedByPersonId,
              trigger: input.trigger ?? "person",
              correlationId: input.correlationId,
            })
            .returning();
          // Same transaction as the insert: an action the agent can never be
          // told about is worse than no action at all.
          await tx.execute(
            sql`update devices set desired_state_version = desired_state_version + 1 where id = ${input.deviceId}`,
          );
          return inserted;
        }),
      catch: (cause) =>
        new PackageActionError({ reason: "write_failed", message: "recording the action", cause }),
    });

    const row = rows[0];
    if (!row) {
      return yield* Effect.fail(
        new PackageActionError({ reason: "write_failed", message: "the action was not recorded" }),
      );
    }
    return row;
  });

/**
 * Hands this device's pending actions to the agent and marks them running.
 *
 * Collect-once: the same `UPDATE ... RETURNING` both claims the rows and
 * returns them, so two polls racing (an agent retrying, or two control-plane
 * replicas) cannot hand the same install to the device twice. Doing this as a
 * select followed by an update would leave exactly that gap.
 */
export const collectPendingActions = (
  db: DbHandle,
  deviceId: string,
  now: Date,
): Effect.Effect<ActionRow[], PackageActionError> =>
  Effect.tryPromise({
    try: () =>
      db
        .update(devicePackageActions)
        .set({ status: "running", startedAt: now })
        .where(
          and(
            eq(devicePackageActions.deviceId, deviceId),
            inArray(devicePackageActions.status, [...COLLECTABLE]),
          ),
        )
        .returning(),
    catch: (cause) =>
      new PackageActionError({ reason: "write_failed", message: "collecting actions", cause }),
  });

export interface ActionOutcome {
  id: string;
  outcome: "succeeded" | "failed";
  detail?: string | undefined;
}

/**
 * Applies the outcomes an agent reported, and returns the rows that actually
 * changed so the caller can emit one event each.
 *
 * Scoped to the reporting device's own actions, and only to rows still
 * `running`: an agent cannot resurrect an expired action, close one twice, or
 * say anything at all about another device's work. The agent is reporting
 * observed state here, not writing history — the events are emitted by the
 * caller (invariant 12).
 */
export const applyActionResults = (
  db: DbHandle,
  deviceId: string,
  results: ReadonlyArray<ActionOutcome>,
  now: Date,
): Effect.Effect<ActionRow[], PackageActionError> =>
  Effect.gen(function* () {
    if (results.length === 0) return [];

    const updated: ActionRow[] = [];
    for (const result of results) {
      const rows = yield* Effect.tryPromise({
        try: () =>
          db
            .update(devicePackageActions)
            .set({
              status: result.outcome,
              finishedAt: now,
              failureReason: result.outcome === "failed" ? (result.detail ?? null) : null,
            })
            .where(
              and(
                eq(devicePackageActions.id, result.id),
                eq(devicePackageActions.deviceId, deviceId),
                eq(devicePackageActions.status, "running"),
              ),
            )
            .returning(),
        catch: (cause) =>
          new PackageActionError({
            reason: "write_failed",
            message: "recording an outcome",
            cause,
          }),
      });
      const row = rows[0];
      if (row) updated.push(row);
    }
    return updated;
  });

/**
 * Gives up on actions the agent collected and never reported back.
 *
 * Runs on the report path rather than as its own timer: a device that is
 * reporting is a device whose stuck actions we can judge, and one that is not
 * reporting has a bigger problem than a spinning row. Returns what it expired
 * so the caller can record it.
 */
export const expireStaleActions = (
  db: DbHandle,
  deviceId: string,
  now: Date,
): Effect.Effect<ActionRow[], PackageActionError> =>
  Effect.tryPromise({
    try: async () => {
      // Nothing can be due before the shortest expiry has passed, so most reports stop here.
      const running = await db
        .select()
        .from(devicePackageActions)
        .where(
          and(
            eq(devicePackageActions.deviceId, deviceId),
            eq(devicePackageActions.status, "running"),
            lt(devicePackageActions.startedAt, new Date(now.getTime() - ACTION_EXPIRY_MS)),
          ),
        );
      if (running.length === 0) return [];
      // Every running action of the batches in play, not only the old ones, so the
      // order inside each batch is complete.
      const starts = [...new Set(running.map((row) => row.startedAt?.getTime() ?? 0))];
      const batchRows = await db
        .select()
        .from(devicePackageActions)
        .where(
          and(
            eq(devicePackageActions.deviceId, deviceId),
            eq(devicePackageActions.status, "running"),
            inArray(
              devicePackageActions.startedAt,
              starts.map((start) => new Date(start)),
            ),
          ),
        );
      const ids = expiredActionIds(batchRows, now);
      if (ids.length === 0) return [];
      return db
        .update(devicePackageActions)
        .set({ status: "expired", finishedAt: now })
        .where(
          and(eq(devicePackageActions.status, "running"), inArray(devicePackageActions.id, ids)),
        )
        .returning();
    },
    catch: (cause) =>
      new PackageActionError({ reason: "write_failed", message: "expiring actions", cause }),
  });

/** Outstanding actions for a device, keyed by package name, for the table. */
export const outstandingActionsByPackage = (
  db: DbHandle,
  deviceId: string,
): Effect.Effect<Map<string, PendingPackageActionView>, PackageActionError> =>
  Effect.gen(function* () {
    const rows = yield* Effect.tryPromise({
      try: () =>
        db
          .select()
          .from(devicePackageActions)
          .where(
            and(
              eq(devicePackageActions.deviceId, deviceId),
              inArray(devicePackageActions.status, [...OUTSTANDING]),
            ),
          ),
      catch: (cause) =>
        new PackageActionError({ reason: "write_failed", message: "reading actions", cause }),
    });
    return new Map(rows.map((row) => [row.packageName, toActionView(row)]));
  });

/**
 * The latest finished action Cloudable queued for an ensure setting, per
 * package. Drives the retry wait (`domain/device/ensure.ts`) and the
 * "failed, next try at" line in the packages table.
 */
export const lastEnsureActionsByPackage = (
  db: DbHandle,
  deviceId: string,
): Effect.Effect<
  Map<
    string,
    {
      status: "succeeded" | "failed" | "expired";
      trigger: "ensure_installed" | "ensure_latest";
      finishedAt: Date;
      failureReason: string | null;
    }
  >,
  PackageActionError
> =>
  Effect.tryPromise({
    try: async () => {
      const rows = await db
        .select({
          packageName: devicePackageActions.packageName,
          status: devicePackageActions.status,
          trigger: devicePackageActions.trigger,
          finishedAt: devicePackageActions.finishedAt,
          failureReason: devicePackageActions.failureReason,
        })
        .from(devicePackageActions)
        .where(
          and(
            eq(devicePackageActions.deviceId, deviceId),
            inArray(devicePackageActions.trigger, ["ensure_installed", "ensure_latest"]),
            inArray(devicePackageActions.status, ["succeeded", "failed", "expired"]),
          ),
        )
        .orderBy(desc(devicePackageActions.finishedAt));
      const latest = new Map<
        string,
        {
          status: "succeeded" | "failed" | "expired";
          trigger: "ensure_installed" | "ensure_latest";
          finishedAt: Date;
          failureReason: string | null;
        }
      >();
      for (const row of rows) {
        if (latest.has(row.packageName) || row.finishedAt === null) continue;
        if (row.trigger === "person") continue;
        if (row.status === "pending" || row.status === "running") continue;
        latest.set(row.packageName, {
          status: row.status,
          trigger: row.trigger,
          finishedAt: row.finishedAt,
          failureReason: row.failureReason,
        });
      }
      return latest;
    },
    catch: (cause) =>
      new PackageActionError({ reason: "write_failed", message: "reading ensure actions", cause }),
  });
