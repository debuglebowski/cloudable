import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
// Runs against the local dev Postgres — see `../services/ssh-ca/SshCaService.test.ts` for why
// (testcontainers timed out in this sandbox). Every row is scoped to a fresh random `orgId`.
import { DEVICE_OS_USER } from "@cloudable/contracts";
import {
  events,
  elevations,
  devices,
  orgs,
  people,
  sessions,
  settingValues,
} from "@cloudable/schema";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Db, DbLive } from "../db/layer";
import { ACCESS_METHODS_ENABLED_KEY } from "../domain/device/settings";
import { EventBus } from "../services/EventBus";
import { LocalSignerLive } from "../services/Signer.local";
import { useAdminAccessPolicy } from "../test-support/admin-access-policy";
import { TunnelServer } from "./server";
import { TunnelSignal } from "./signal";

// `provideMerge`, not `provide`: `TunnelServer.mintSession` calls `mintSessionToken`, which
// reads `SignerTag` lazily *when invoked*, not only while `TunnelServer.Default` itself is
// being constructed — `provide` would satisfy construction but then hide `Signer` from the
// context a caller later runs `mintSession` in, failing at call time despite type-checking
// cleanly. `provideMerge` keeps `Db`/`EventBus`/`Signer`/`TunnelSignal` in the final context
// alongside `TunnelServer` itself — the last of those is also read directly by several tests
// below, to assert `TunnelServer` actually pushed to it. See the identical comment in
// `../layers.ts`.
const TestLayer = TunnelServer.Default.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventBus.Default.pipe(Layer.provide(DbLive)),
      LocalSignerLive,
      DbLive,
      TunnelSignal.Default,
    ),
  ),
);

async function withOrgAndDevice<T>(
  state: "running" | "stopped" | "archived_restorable",
  run: (ctx: { orgId: string; deviceId: string; ownerPersonId: string }) => Promise<T>,
): Promise<T> {
  const program = Effect.gen(function* () {
    const db = yield* Db;
    const [org] = yield* Effect.tryPromise(() =>
      db
        .insert(orgs)
        .values({ name: `test-${crypto.randomUUID()}` })
        .returning({ id: orgs.id }),
    );
    if (!org) throw new Error("failed to insert org");
    // A real owner: a device with no owner is open to nobody (`access-authorization.ts`).
    const [owner] = yield* Effect.tryPromise(() =>
      db
        .insert(people)
        .values({ orgId: org.id, email: `${crypto.randomUUID()}@example.com`, role: "member" })
        .returning({ id: people.id }),
    );
    if (!owner) throw new Error("failed to insert owner");
    const [device] = yield* Effect.tryPromise(() =>
      db
        .insert(devices)
        .values({
          orgId: org.id,
          name: "m-1",
          provider: "fake",
          region: "eastus",
          sizeSku: "Standard_B2s",
          image: "ubuntu-24.04",
          state,
          ownerPersonId: owner.id,
        })
        .returning({ id: devices.id }),
    );
    if (!device) throw new Error("failed to insert device");
    return { orgId: org.id, deviceId: device.id, ownerPersonId: owner.id };
  });
  const ctx = await Effect.runPromise(Effect.provide(program, DbLive));
  return run(ctx);
}

const queryDb = <A>(effect: Effect.Effect<A, unknown, Db>) =>
  Effect.runPromise(Effect.provide(effect, DbLive));

describe("TunnelServer (against local dev Postgres)", () => {
  test("mintSession against a running device persists a session and emits access.session_started", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const personId = ownerPersonId;
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });
      });

      const minted = await Effect.runPromise(Effect.provide(program, TestLayer));
      expect(minted.token.split(".")).toHaveLength(2);
      expect(minted.expiresAt.getTime()).toBeGreaterThan(Date.now());

      const { sessionRow, eventRows } = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          const sessionRows = yield* Effect.tryPromise(() =>
            db.select().from(sessions).where(eq(sessions.id, minted.sessionId)),
          );
          const evRows = yield* Effect.tryPromise(() =>
            db.select().from(events).where(eq(events.correlationId, minted.sessionId)),
          );
          return { sessionRow: sessionRows[0], eventRows: evRows };
        }),
      );

      expect(sessionRow?.deviceId).toBe(deviceId);
      expect(sessionRow?.personId).toBe(personId);
      expect(sessionRow?.method).toBe("terminal");
      expect(sessionRow?.endedAt).toBeNull();
      // The minted token is persisted, not just returned — this is what an attach handler
      // replays to the daemon later (the browser never resupplies it, per the approved plan).
      expect(sessionRow?.sessionToken).toBe(minted.token);

      expect(eventRows).toHaveLength(1);
      expect(eventRows[0]?.type).toBe("access.session_started");
    });
  });

  test("mintSession against a stopped device is denied and emits access.session_denied", async () => {
    await withOrgAndDevice("stopped", async ({ orgId, deviceId, ownerPersonId }) => {
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId: ownerPersonId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "ssh",
        });
      });

      const error = await Effect.runPromise(Effect.provide(Effect.flip(program), TestLayer));
      expect(error.reason).toBe("denied");
      expect(error.detail).toBe("device_stopped");

      const deniedEvents = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* Effect.tryPromise(() =>
            db.select().from(events).where(eq(events.deviceId, deviceId)),
          );
        }),
      );
      expect(deniedEvents.some((e) => e.type === "access.session_denied")).toBe(true);
    });
  });

  test("mintSession against a nonexistent device is denied with device_not_found", async () => {
    await withOrgAndDevice("running", async ({ orgId }) => {
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId: crypto.randomUUID(),
          idpIdentity: "kalle@normain.com",
          targetMachineId: crypto.randomUUID(),
          method: "terminal",
        });
      });
      const error = await Effect.runPromise(Effect.provide(Effect.flip(program), TestLayer));
      expect(error.detail).toBe("device_not_found");
    });
  });

  // REQUIRED FAILURE PATH: mintSession's device lookup used to be `WHERE id = ?` with no
  // org filter at all — a device belonging to a DIFFERENT org than the caller resolved
  // successfully, letting any authenticated person in any org mint a session against any
  // other org's device by id (a cross-tenant IDOR). It must resolve exactly like a
  // nonexistent device: same "device_not_found" reason, never a distinct "wrong org"
  // reason that would confirm the id belongs to someone else's tenant.
  test("REQUIRED FAILURE PATH: mintSession against a real device in a DIFFERENT org is denied with device_not_found, not leaked as a distinct reason", async () => {
    await withOrgAndDevice("running", async ({ deviceId }) => {
      const otherOrgId = crypto.randomUUID();
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId: otherOrgId,
          personId: crypto.randomUUID(),
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });
      });
      const error = await Effect.runPromise(Effect.provide(Effect.flip(program), TestLayer));
      expect(error.reason).toBe("denied");
      expect(error.detail).toBe("device_not_found");

      // Session bookkeeping must show no trace of a session against the real device
      // under the wrong org — a leaked cross-org session row would itself be a tenant
      // isolation break in the audit trail, denial or not.
      const sessionRows = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* Effect.tryPromise(() =>
            db.select().from(sessions).where(eq(sessions.deviceId, deviceId)),
          );
        }),
      );
      expect(sessionRows).toHaveLength(0);
    });
  });

  /**
   * Supersedes an older test that fed `mintSession` a `targetOsUser` of
   * `"-c"` and asserted it was refused. There is no such input any more: the
   * field left the wire, because shape-checking it was never the point. It
   * accepted `"root"`, and the console's terminal dialog sent exactly that,
   * so every web terminal session ran as root on a device whose whole model
   * is one unprivileged user.
   *
   * The property worth guarding is now stronger and simpler — the session is
   * for the device's own user, and nothing a caller sends can change that.
   * Asserted on the signed token's claims, which is what the daemon reads and
   * hands to `su`.
   */
  test("mintSession always targets the device's own OS user, never root", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId: ownerPersonId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });
      });

      const minted = await Effect.runPromise(Effect.provide(program, TestLayer));
      const [claimsSegment] = minted.token.split(".") as [string, string];
      const claims = JSON.parse(Buffer.from(claimsSegment, "base64url").toString("utf8"));

      expect(claims.targetOsUser).toBe(DEVICE_OS_USER);
      expect(claims.targetOsUser).not.toBe("root");
    });
  });

  // Access method is policy, inherited through the chain. These four tests
  // cover: no configured policy (default = both enabled), an org-level restriction, a
  // device-level override of an org-level restriction, and a device-level restriction on
  // top of no org-level setting at all — the same org→device chain every other inherited
  // setting in this codebase uses.
  describe("mintSession: access method policy", () => {
    test("with no access_methods setting configured anywhere, both terminal and ssh are allowed", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        for (const method of ["terminal", "ssh"] as const) {
          const minted = await Effect.runPromise(
            Effect.provide(
              Effect.gen(function* () {
                const tunnel = yield* TunnelServer;
                return yield* tunnel.mintSession({
                  orgId,
                  personId: ownerPersonId,
                  idpIdentity: "kalle@normain.com",
                  targetMachineId: deviceId,
                  method,
                });
              }),
              TestLayer,
            ),
          );
          expect(minted.sessionId).toBeTruthy();
        }
      });
    });

    // A row written before `files` existed has only the two old keys. `resolveWithDefault`
    // returns a stored value VERBATIM — it does not merge per-key defaults — so without
    // `resolveAccessMethodsEnabled` merging onto the default, `value.files` is `undefined`,
    // every mint is denied `method_disabled`, and the file interface is invisibly dead on
    // every org that had ever configured access methods. Fails closed, so not a hole; it
    // just means the feature silently does not exist for existing installs.
    test("a stored access_methods row predating `files` still resolves files as enabled", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        await queryDb(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* Effect.tryPromise(() =>
              db.insert(settingValues).values({
                scopeType: "org",
                scopeId: orgId,
                key: ACCESS_METHODS_ENABLED_KEY,
                value: { webTerminal: true, ssh: true },
                source: "org",
              }),
            );
          }),
        );

        const minted = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const tunnel = yield* TunnelServer;
              return yield* tunnel.mintSession({
                orgId,
                personId: ownerPersonId,
                idpIdentity: "kalle@normain.com",
                targetMachineId: deviceId,
                method: "files",
              });
            }),
            TestLayer,
          ),
        );
        expect(minted.sessionId).toBeTruthy();
      });
    });

    test("REQUIRED FAILURE PATH: an explicit files:false still denies a files session", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        await queryDb(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* Effect.tryPromise(() =>
              db.insert(settingValues).values({
                scopeType: "org",
                scopeId: orgId,
                key: ACCESS_METHODS_ENABLED_KEY,
                value: { webTerminal: true, ssh: true, files: false },
                source: "org",
              }),
            );
          }),
        );

        const error = await Effect.runPromise(
          Effect.provide(
            Effect.flip(
              Effect.gen(function* () {
                const tunnel = yield* TunnelServer;
                return yield* tunnel.mintSession({
                  orgId,
                  personId: ownerPersonId,
                  idpIdentity: "kalle@normain.com",
                  targetMachineId: deviceId,
                  method: "files",
                });
              }),
            ),
            TestLayer,
          ),
        );
        expect(error.detail).toBe("method_disabled");
      });
    });

    test("REQUIRED FAILURE PATH: an org-level access_methods setting that excludes a method denies mintSession with method_disabled", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        await queryDb(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* Effect.tryPromise(() =>
              db.insert(settingValues).values({
                scopeType: "org",
                scopeId: orgId,
                key: ACCESS_METHODS_ENABLED_KEY,
                value: { webTerminal: false, ssh: true },
                source: "org",
              }),
            );
          }),
        );

        const program = Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId: ownerPersonId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method: "terminal",
          });
        });
        const error = await Effect.runPromise(Effect.provide(Effect.flip(program), TestLayer));
        expect(error.reason).toBe("denied");
        expect(error.detail).toBe("method_disabled");
      });
    });

    test("a device-level access_methods setting overrides an org-level restriction (lowest scope wins)", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        await queryDb(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* Effect.tryPromise(() =>
              db.insert(settingValues).values([
                {
                  scopeType: "org",
                  scopeId: orgId,
                  key: ACCESS_METHODS_ENABLED_KEY,
                  value: { webTerminal: false, ssh: true },
                  source: "org",
                },
                {
                  scopeType: "device",
                  scopeId: deviceId,
                  key: ACCESS_METHODS_ENABLED_KEY,
                  value: { webTerminal: true, ssh: true },
                  source: "device",
                },
              ]),
            );
          }),
        );

        const minted = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const tunnel = yield* TunnelServer;
              return yield* tunnel.mintSession({
                orgId,
                personId: ownerPersonId,
                idpIdentity: "kalle@normain.com",
                targetMachineId: deviceId,
                method: "terminal",
              });
            }),
            TestLayer,
          ),
        );
        expect(minted.sessionId).toBeTruthy();
      });
    });

    test("REQUIRED FAILURE PATH: a device-level restriction denies mintSession even with no org-level setting at all", async () => {
      await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
        await queryDb(
          Effect.gen(function* () {
            const db = yield* Db;
            yield* Effect.tryPromise(() =>
              db.insert(settingValues).values({
                scopeType: "device",
                scopeId: deviceId,
                key: ACCESS_METHODS_ENABLED_KEY,
                value: { webTerminal: true, ssh: false },
                source: "device",
              }),
            );
          }),
        );

        const program = Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId: ownerPersonId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method: "ssh",
          });
        });
        const error = await Effect.runPromise(Effect.provide(Effect.flip(program), TestLayer));
        expect(error.reason).toBe("denied");
        expect(error.detail).toBe("method_disabled");
      });
    });
  });

  // Admin connecting to a device they do not own needs a granted elevation.
  // Every other test in this file mints against a NULL-owner device (the established
  // fixture shape for everything above), which this gate deliberately exempts — see
  // `access-authorization.ts`'s own doc comment. These tests need a REAL owner, so they
  // use their own seeding helper rather than `withOrgAndDevice` (which always creates a
  // fresh org internally and has no way to attach a pre-existing person to it as owner).
  describe("mintSession: ownership & elevation", () => {
    useAdminAccessPolicy("with_approval");
    const seedOrgAndOwnedDevice = () =>
      queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          const [org] = yield* Effect.tryPromise(() =>
            db
              .insert(orgs)
              .values({ name: `test-${crypto.randomUUID()}` })
              .returning({ id: orgs.id }),
          );
          if (!org) throw new Error("failed to insert org");
          const [owner] = yield* Effect.tryPromise(() =>
            db
              .insert(people)
              .values({
                orgId: org.id,
                email: `${crypto.randomUUID()}@example.com`,
                role: "member",
              })
              .returning(),
          );
          if (!owner) throw new Error("failed to insert owner");
          const [device] = yield* Effect.tryPromise(() =>
            db
              .insert(devices)
              .values({
                orgId: org.id,
                name: "m-1",
                provider: "fake",
                region: "eastus",
                sizeSku: "Standard_B2s",
                image: "ubuntu-24.04",
                state: "running",
                ownerPersonId: owner.id,
              })
              .returning({ id: devices.id }),
          );
          if (!device) throw new Error("failed to insert device");
          return { orgId: org.id, deviceId: device.id, ownerPersonId: owner.id };
        }),
      );

    const seedPerson = (orgId: string) =>
      queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          const [person] = yield* Effect.tryPromise(() =>
            db
              .insert(people)
              .values({ orgId, email: `${crypto.randomUUID()}@example.com`, role: "member" })
              .returning(),
          );
          if (!person) throw new Error("failed to insert person");
          return person;
        }),
      );

    const seedElevation = (row: {
      orgId: string;
      personId: string;
      deviceId: string;
      level: "file_recovery" | "shell";
      status: "granted";
      expiresAt: Date;
    }) =>
      queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          yield* Effect.tryPromise(() =>
            db.insert(elevations).values({
              orgId: row.orgId,
              personId: row.personId,
              deviceId: row.deviceId,
              level: row.level,
              reason: "test grant",
              approvalId: null,
              grantedAt: new Date(Date.now() - 60_000),
              expiresAt: row.expiresAt,
              status: row.status,
            }),
          );
        }),
      );

    const mint = (
      personId: string,
      orgId: string,
      deviceId: string,
      method: "terminal" | "ssh" | "files" = "terminal",
    ) =>
      Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method,
        });
      });

    test("the device's own owner may open a session with no elevation at all", async () => {
      const { orgId, deviceId, ownerPersonId } = await seedOrgAndOwnedDevice();
      const minted = await Effect.runPromise(
        Effect.provide(mint(ownerPersonId, orgId, deviceId), TestLayer),
      );
      expect(minted.sessionId).toBeTruthy();
    });

    test("REQUIRED FAILURE PATH: a non-owner with no elevation is denied with elevation_required", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      const error = await Effect.runPromise(
        Effect.provide(Effect.flip(mint(stranger.id, orgId, deviceId)), TestLayer),
      );
      expect(error.reason).toBe("denied");
      expect(error.detail).toBe("elevation_required");
    });

    test("a non-owner with a granted, unexpired, shell-level elevation for that device may open a session", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "shell",
        status: "granted",
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const minted = await Effect.runPromise(
        Effect.provide(mint(stranger.id, orgId, deviceId), TestLayer),
      );
      expect(minted.sessionId).toBeTruthy();
    });

    test("REQUIRED FAILURE PATH: a file_recovery-level elevation does not satisfy the shell-level gate", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "file_recovery",
        status: "granted",
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const error = await Effect.runPromise(
        Effect.provide(Effect.flip(mint(stranger.id, orgId, deviceId)), TestLayer),
      );
      expect(error.detail).toBe("elevation_required");
    });

    // The four (grant, method) combinations that define the two elevation levels. Read
    // together they are the whole rule: `shell` opens everything, `file_recovery` opens
    // only files. If any one of these four flips, the levels have collapsed into one and
    // the cheaper approval floor in `domain/elevation/policy.ts` has become a route to the
    // dearer one.
    test("a file_recovery elevation DOES satisfy a files session", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "file_recovery",
        status: "granted",
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const minted = await Effect.runPromise(
        Effect.provide(mint(stranger.id, orgId, deviceId, "files"), TestLayer),
      );
      expect(minted.sessionId).toBeTruthy();
    });

    test("a shell elevation also satisfies a files session — shell dominates", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "shell",
        status: "granted",
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const minted = await Effect.runPromise(
        Effect.provide(mint(stranger.id, orgId, deviceId, "files"), TestLayer),
      );
      expect(minted.sessionId).toBeTruthy();
    });

    test("REQUIRED FAILURE PATH: a non-owner with no elevation is denied a files session too", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      const error = await Effect.runPromise(
        Effect.provide(Effect.flip(mint(stranger.id, orgId, deviceId, "files")), TestLayer),
      );
      expect(error.detail).toBe("elevation_required");
    });

    test("REQUIRED FAILURE PATH: an expired file_recovery elevation does not satisfy a files session", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "file_recovery",
        status: "granted",
        expiresAt: new Date(Date.now() - 1_000),
      });

      const error = await Effect.runPromise(
        Effect.provide(Effect.flip(mint(stranger.id, orgId, deviceId, "files")), TestLayer),
      );
      expect(error.detail).toBe("elevation_required");
    });

    test("REQUIRED FAILURE PATH: an already-expired shell-level elevation does not satisfy the gate", async () => {
      const { orgId, deviceId } = await seedOrgAndOwnedDevice();
      const stranger = await seedPerson(orgId);
      await seedElevation({
        orgId,
        personId: stranger.id,
        deviceId,
        level: "shell",
        status: "granted",
        expiresAt: new Date(Date.now() - 1_000),
      });

      const error = await Effect.runPromise(
        Effect.provide(Effect.flip(mint(stranger.id, orgId, deviceId)), TestLayer),
      );
      expect(error.detail).toBe("elevation_required");
    });
  });

  test("endSession sets endedAt/durationSeconds and emits access.session_ended", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const mint = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        return yield* tunnel.mintSession({
          orgId,
          personId: ownerPersonId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });
      });
      const minted = await Effect.runPromise(Effect.provide(mint, TestLayer));

      const end = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        yield* tunnel.endSession({ orgId, sessionId: minted.sessionId, reason: "person_ended" });
      });
      await Effect.runPromise(Effect.provide(end, TestLayer));

      const { row, endedEvent } = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          const rows = yield* Effect.tryPromise(() =>
            db.select().from(sessions).where(eq(sessions.id, minted.sessionId)),
          );
          const evRows = yield* Effect.tryPromise(() =>
            db
              .select()
              .from(events)
              .where(eq(events.correlationId, minted.sessionId))
              .then((r) => r.filter((e) => e.type === "access.session_ended")),
          );
          return { row: rows[0], endedEvent: evRows[0] };
        }),
      );
      expect(row?.endedAt).not.toBeNull();
      expect(row?.durationSeconds).toBeGreaterThanOrEqual(0);
      // `reason` is now persisted (previously silently discarded) — both on the row and in
      // the event payload.
      expect(row?.terminationReason).toBe("person_ended");
      expect(endedEvent?.payload).toMatchObject({ reason: "person_ended" });

      const endError = await Effect.runPromise(Effect.provide(Effect.flip(end), TestLayer));
      expect(endError.reason).toBe("not_found");
    });
  });

  test("endSession pushes a session_terminate tunnel signal for the ended session", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      // One `runPromise` for the whole thing (see the mintSession signal test above for why)
      // — this is the person-initiated end path, the one with a real, already-wired
      // production HTTP endpoint (`POST /api/v1/access/sessions/end`), so a regression here
      // would leave a real tunnel client with no way to ever learn to disconnect.
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        const minted = yield* tunnel.mintSession({
          orgId,
          personId: ownerPersonId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });

        const signal = yield* TunnelSignal;
        // Drain the session_waiting signal `mintSession` just pushed, so the signal read
        // below is unambiguously the one `endSession` pushes, not that one.
        yield* signal.next(deviceId);

        yield* tunnel.endSession({ orgId, sessionId: minted.sessionId });
        const delivered = yield* signal.next(deviceId);
        return { sessionId: minted.sessionId, delivered };
      });

      const { sessionId, delivered } = await Effect.runPromise(Effect.provide(program, TestLayer));
      expect(delivered).toEqual({ type: "session_terminate", sessionId });
    });
  });

  test("terminateSessionsForDevice ends every live session and emits one access.session_ended per session", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const mint = (personId: string) =>
        Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method: "terminal",
          });
        });

      const a = await Effect.runPromise(Effect.provide(mint(ownerPersonId), TestLayer));
      const b = await Effect.runPromise(Effect.provide(mint(ownerPersonId), TestLayer));

      const terminated = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const tunnel = yield* TunnelServer;
            return yield* tunnel.terminateSessionsForDevice({
              orgId,
              deviceId,
              reason: "access disabled by policy",
            });
          }),
          TestLayer,
        ),
      );
      expect(terminated).toBe(2);

      const { rows, endedEvents } = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          const sessionRows = yield* Effect.tryPromise(() =>
            db.select().from(sessions).where(eq(sessions.deviceId, deviceId)),
          );
          const evRows = yield* Effect.tryPromise(() =>
            db
              .select()
              .from(events)
              .where(eq(events.deviceId, deviceId))
              .then((r) => r.filter((e) => e.type === "access.session_ended")),
          );
          return { rows: sessionRows, endedEvents: evRows };
        }),
      );
      expect(rows.every((r) => r.endedAt !== null)).toBe(true);
      expect(rows.map((r) => r.id).sort()).toEqual([a.sessionId, b.sessionId].sort());
      // `reason` is now persisted per row and per emitted event (previously silently
      // discarded — `terminateSessionsForDevice`'s `reason` param had zero effect on either).
      expect(rows.every((r) => r.terminationReason === "access disabled by policy")).toBe(true);
      expect(endedEvents).toHaveLength(2);
      expect(
        endedEvents.every(
          (e) => (e.payload as { reason?: string }).reason === "access disabled by policy",
        ),
      ).toBe(true);
    });
  });

  test("mintSession pushes a session_waiting tunnel signal for the target device", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      // Everything runs against the one `TestLayer` instance this single `runPromise` builds
      // — reading the signal back via a *separate* `Effect.provide(..., TestLayer)` call
      // would build a second, unrelated `TunnelSignal` instance (Effect layers aren't
      // memoized across independent top-level runs) and never see what was pushed here.
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        const minted = yield* tunnel.mintSession({
          orgId,
          personId: ownerPersonId,
          idpIdentity: "kalle@normain.com",
          targetMachineId: deviceId,
          method: "terminal",
        });
        const signal = yield* TunnelSignal;
        const delivered = yield* signal.next(deviceId);
        return { minted, delivered };
      });

      const { minted, delivered } = await Effect.runPromise(Effect.provide(program, TestLayer));
      expect(delivered).toEqual({ type: "session_waiting", sessionId: minted.sessionId });
    });
  });

  test("mintSession denied against a non-running device pushes no tunnel signal", async () => {
    await withOrgAndDevice("stopped", async ({ orgId, deviceId, ownerPersonId }) => {
      const program = Effect.gen(function* () {
        const tunnel = yield* TunnelServer;
        yield* Effect.either(
          tunnel.mintSession({
            orgId,
            personId: ownerPersonId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method: "terminal",
          }),
        );
        const signal = yield* TunnelSignal;
        return yield* signal.next(deviceId).pipe(Effect.timeout("300 millis"), Effect.either);
      });

      const result = await Effect.runPromise(Effect.provide(program, TestLayer));
      expect(result._tag).toBe("Left"); // timed out — nothing was ever pushed to signal
    });
  });

  // `webTerminal` and `files` are separately disablable, so "disabling terminates live
  // sessions" has to mean disabling THAT method terminates THAT method's sessions.
  // Unfiltered, turning off the web terminal would also drop every live file session on
  // the device — disconnecting people from a method that was never taken away from them.
  test("terminateSessionsForDevice with a methods filter ends only those methods' sessions", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const mint = (method: "terminal" | "files") =>
        Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId: ownerPersonId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method,
          });
        });

      const terminal = await Effect.runPromise(Effect.provide(mint("terminal"), TestLayer));
      const files = await Effect.runPromise(Effect.provide(mint("files"), TestLayer));

      const terminated = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const tunnel = yield* TunnelServer;
            return yield* tunnel.terminateSessionsForDevice({
              orgId,
              deviceId,
              reason: "access.web_terminal_disabled",
              methods: ["terminal"],
            });
          }),
          TestLayer,
        ),
      );
      expect(terminated).toBe(1);

      const rows = await queryDb(
        Effect.gen(function* () {
          const db = yield* Db;
          return yield* Effect.tryPromise(() =>
            db.select().from(sessions).where(eq(sessions.deviceId, deviceId)),
          );
        }),
      );
      const terminalRow = rows.find((r) => r.id === terminal.sessionId);
      const filesRow = rows.find((r) => r.id === files.sessionId);
      expect(terminalRow?.endedAt).not.toBeNull();
      expect(terminalRow?.terminationReason).toBe("access.web_terminal_disabled");
      expect(filesRow?.endedAt).toBeNull();
    });
  });

  test("terminateSessionsForDevice with no methods filter still ends every session", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const mint = (method: "terminal" | "files") =>
        Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId: ownerPersonId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method,
          });
        });

      await Effect.runPromise(Effect.provide(mint("terminal"), TestLayer));
      await Effect.runPromise(Effect.provide(mint("files"), TestLayer));

      // Whole-device events (archive, restart, offboarding) pass no filter and must keep
      // closing everything — the filter is opt-in, not a behaviour change for them.
      const terminated = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const tunnel = yield* TunnelServer;
            return yield* tunnel.terminateSessionsForDevice({
              orgId,
              deviceId,
              reason: "device archived",
            });
          }),
          TestLayer,
        ),
      );
      expect(terminated).toBe(2);
    });
  });

  test("terminateSessionsForDevice pushes one session_terminate tunnel signal per session ended", async () => {
    await withOrgAndDevice("running", async ({ orgId, deviceId, ownerPersonId }) => {
      const mint = (personId: string) =>
        Effect.gen(function* () {
          const tunnel = yield* TunnelServer;
          return yield* tunnel.mintSession({
            orgId,
            personId,
            idpIdentity: "kalle@normain.com",
            targetMachineId: deviceId,
            method: "terminal",
          });
        });

      const program = Effect.gen(function* () {
        const a = yield* mint(ownerPersonId);
        const b = yield* mint(ownerPersonId);

        const signal = yield* TunnelSignal;
        // Drain the two `session_waiting` signals the mints above just pushed, so the
        // terminate signals below are the next ones in queue, not mixed in behind them.
        yield* signal.next(deviceId);
        yield* signal.next(deviceId);

        const tunnel = yield* TunnelServer;
        yield* tunnel.terminateSessionsForDevice({
          orgId,
          deviceId,
          reason: "access disabled by policy",
        });

        const first = yield* signal.next(deviceId);
        const second = yield* signal.next(deviceId);
        return { sessionIds: [a.sessionId, b.sessionId], delivered: [first, second] };
      });

      const { sessionIds, delivered } = await Effect.runPromise(Effect.provide(program, TestLayer));
      expect(delivered.every((d) => d?.type === "session_terminate")).toBe(true);
      expect(delivered.map((d) => (d as { sessionId: string }).sessionId).sort()).toEqual(
        [...sessionIds].sort(),
      );
    });
  });
});
