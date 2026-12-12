import * as crypto from "node:crypto";
import { VULNERABILITY_SCAN_POLL_KEY } from "@cloudable/contracts";
import type { DomainEvent } from "@cloudable/events";
import { events, deviceCredentials, devices, physicalDevices } from "@cloudable/schema";
import { HttpApiBuilder, HttpServerResponse } from "@effect/platform";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { ulid } from "ulid";
import { Db } from "../../db/layer";
import { getAgentRelease } from "../../domain/agent-update/release";
import { DeviceService } from "../../domain/device/DeviceService";
import { recordHardeningBaseline } from "../../domain/device/hardening-baseline";
import {
  applyActionResults,
  collectPendingActions,
  expireStaleActions,
} from "../../domain/device/package-actions";
import { recordReportedPosture } from "../../domain/device/posture";
import { recordReportedAptState } from "../../domain/organisation/apt-repositories";
import { nixpkgsCommitFor, readNixSnapshot } from "../../domain/organisation/nix-snapshot";
import {
  recordReportedScanTools,
  recordReportedScanner,
  recordVulnerabilityScan,
} from "../../domain/vulnerability-scan/ingest";
import { pollSettingsFor } from "../../domain/vulnerability-scan/poll-settings";
import { pendingScanRequestFor } from "../../domain/vulnerability-scan/scan-request";
import { scanToolsEtagSuffix } from "../../domain/vulnerability-scan/scan-tools-release";
import { scannerEtagSuffix } from "../../domain/vulnerability-scan/scanner-release";
import { EventBus } from "../../services/EventBus";
import { AgentSessionToken } from "../../services/attestation/AgentSessionToken";
import { AttestationRegistryTag } from "../../services/attestation/AttestationMethod";
import { DeviceDirectory } from "../../services/attestation/DeviceDirectory";
import { Api } from "../api";
import { bearerToken } from "../bearer-token";
import { AgentUnauthorized, AttestRejected } from "../routes/agent-protocol";

/**
 * Attributed to `agent.attestation_failed` when the rejected credential had
 * no decodable claim to attribute it to (`events.org_id` is `NOT NULL` and
 * this failure is, by definition, from a caller we can't identify — the
 * envelope table has no "unknown tenant" concept, and this sentinel is
 * the pragmatic stand-in for one).
 */
const UNATTRIBUTED_ORG_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Builds an envelope + payload for one of the agent-authored event types.
 * `EventBus.publish` overwrites `id`/`recordedAt` regardless of what's
 * passed here (append-only invariant — see `EventBus.ts`), so the values
 * below are placeholders for those two fields only.
 */
const makeEvent = <T extends DomainEvent["type"]>(
  type: T,
  fields: { orgId: string; actorId: string; deviceId: string | null },
  payload: Extract<DomainEvent, { type: T }>["payload"],
): DomainEvent =>
  ({
    id: "",
    occurredAt: new Date(),
    recordedAt: new Date(),
    orgId: fields.orgId,
    actorType: "agent",
    actorId: fields.actorId,
    deviceId: fields.deviceId,
    correlationId: crypto.randomUUID(),
    schemaVersion: 1,
    type,
    payload,
  }) as DomainEvent;

/**
 * Best-effort, in-memory diff of consecutive `/report` bodies per device,
 * standing in for real diffing against *persisted* last-observed state.
 * Deliberately not durable: it resets on every control-plane restart (so a
 * device that was already reporting unchanged state re-emits one
 * `device.state_reported` after a deploy — an acceptable, documented
 * false positive), and it lives in this process only (multiple control-
 * plane replicas would each keep their own). Storing last-observed state
 * durably needs a `packages/schema` column this unit doesn't own; unit 6
 * replaces this with its proper `deriveEvents` pattern. See this unit's PR
 * description.
 */
const lastObserved = new Map<
  string,
  {
    installedPackages: readonly string[];
    openPorts: readonly number[];
    runningAccessMethods: readonly string[];
  }
>();

const arraysEqual = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const detectChange = (
  deviceId: string,
  report: {
    /** Null when the device did not read it this time: the last reading stands. */
    installedPackages: readonly string[] | null;
    openPorts: readonly number[];
    runningAccessMethods: readonly string[];
  },
): Record<string, unknown> | null => {
  const previous = lastObserved.get(deviceId);
  const installedPackages = report.installedPackages ?? previous?.installedPackages ?? [];
  lastObserved.set(deviceId, {
    installedPackages,
    openPorts: report.openPorts,
    runningAccessMethods: report.runningAccessMethods,
  });
  if (!previous) return null;

  const changes: Record<string, unknown> = {};
  if (!arraysEqual(previous.installedPackages, installedPackages)) {
    changes.installedPackages = { from: previous.installedPackages, to: installedPackages };
  }
  if (!arraysEqual(previous.openPorts, report.openPorts)) {
    changes.openPorts = { from: previous.openPorts, to: report.openPorts };
  }
  // `configState.runningAccessMethods` — diffed the
  // same way as `installedPackages`/`openPorts` above: report-over-report equality,
  // surfaced as part of one `device.state_reported`, never on a no-op report.
  if (!arraysEqual(previous.runningAccessMethods, report.runningAccessMethods)) {
    changes.runningAccessMethods = {
      from: previous.runningAccessMethods,
      to: report.runningAccessMethods,
    };
  }
  return Object.keys(changes).length > 0 ? changes : null;
};

/**
 * The rejections that need one more read once the device is known to be live:
 *
 * - `device_lost`: a Mac reported lost attests with nothing. Its credentials are revoked when it
 *   is reported, so this is the second lock, not the first.
 * - `join_token_superseded`: a legacy `jt.` join token is refused for a device that has been
 *   issued any device credential (decision D8). The token is stateless and cannot be revoked on
 *   its own, so once the device has enrolled the safer key, the old one must stop working.
 *   A device that never enrolled keeps working with its join token.
 */
const laterRejection = (db: Db["Type"], method: string, deviceId: string) =>
  Effect.gen(function* () {
    const [physical] = yield* Effect.tryPromise(() =>
      db
        .select({ lostAt: physicalDevices.lostAt })
        .from(physicalDevices)
        .where(eq(physicalDevices.deviceId, deviceId))
        .limit(1),
    ).pipe(Effect.orDie);
    if (physical?.lostAt) return "device_lost";
    if (method !== "join_token") return null;
    const [credential] = yield* Effect.tryPromise(() =>
      db
        .select({ id: deviceCredentials.id })
        .from(deviceCredentials)
        .where(eq(deviceCredentials.deviceId, deviceId))
        .limit(1),
    ).pipe(Effect.orDie);
    return credential ? "join_token_superseded" : null;
  });

export const AgentProtocolLive = HttpApiBuilder.group(Api, "agent-protocol", (handlers) =>
  handlers
    .handle("attest", ({ payload }) =>
      Effect.gen(function* () {
        const registry = yield* AttestationRegistryTag;
        const sessions = yield* AgentSessionToken;
        const eventBus = yield* EventBus;
        const directory = yield* DeviceDirectory;

        const attestation = registry.get(payload.method);
        if (!attestation) {
          return yield* Effect.fail(new AttestRejected({ reason: "unsupported_method" }));
        }

        const claim = yield* attestation.verifyCredential(payload.credential).pipe(
          Effect.catchAll((error) =>
            Effect.gen(function* () {
              yield* eventBus
                .publish([
                  makeEvent(
                    "agent.attestation_failed",
                    {
                      orgId: error.claimedOrgId ?? UNATTRIBUTED_ORG_ID,
                      actorId: error.claimedDeviceId ?? "unknown",
                      deviceId: error.claimedDeviceId ?? null,
                    },
                    { method: attestation.method, reason: error.reason },
                  ),
                ])
                .pipe(Effect.orDie);
              return yield* Effect.fail(new AttestRejected({ reason: error.reason }));
            }),
          ),
        );

        const device = yield* directory.findById(claim.deviceId);

        const db = yield* Db;
        const rejectionReason = !device
          ? "device_not_found"
          : device.orgId !== claim.orgId
            ? "org_mismatch"
            : device.state.startsWith("archived")
              ? "device_archived"
              : yield* laterRejection(db, attestation.method, claim.deviceId);

        if (rejectionReason !== null) {
          yield* eventBus
            .publish([
              makeEvent(
                "agent.attestation_failed",
                { orgId: claim.orgId, actorId: claim.deviceId, deviceId: claim.deviceId },
                { method: attestation.method, reason: rejectionReason },
              ),
            ])
            .pipe(Effect.orDie);
          return yield* Effect.fail(new AttestRejected({ reason: rejectionReason }));
        }

        // Only the identity goes into the session, never the credential an enroll just issued.
        const { token, expiresAt } = sessions.mint({
          orgId: claim.orgId,
          deviceId: claim.deviceId,
        });

        yield* eventBus
          .publish([
            makeEvent(
              "agent.attested",
              { orgId: claim.orgId, actorId: claim.deviceId, deviceId: claim.deviceId },
              { method: attestation.method },
            ),
          ])
          .pipe(Effect.orDie);

        return {
          bearerToken: token,
          expiresAt: expiresAt.toISOString(),
          orgId: claim.orgId,
          machineId: claim.deviceId,
          ...(claim.issuedCredential !== undefined
            ? { deviceCredential: claim.issuedCredential }
            : {}),
        };
      }),
    )
    .handle("poll", ({ request }) =>
      Effect.gen(function* () {
        const sessions = yield* AgentSessionToken;

        const token = bearerToken(request.headers.authorization);
        if (!token) {
          return yield* Effect.fail(new AgentUnauthorized({ reason: "missing_bearer_token" }));
        }
        const identity = yield* sessions
          .verify(token)
          .pipe(Effect.mapError((error) => new AgentUnauthorized({ reason: error.reason })));

        const deviceService = yield* DeviceService;
        const db = yield* Db;

        const desired = yield* deviceService
          .desiredStateFor(identity.deviceId, identity.orgId)
          .pipe(Effect.catchAll(() => Effect.succeed(null)));
        if (!desired) {
          return yield* Effect.fail(new AgentUnauthorized({ reason: "device_not_found" }));
        }

        // The bundled scanner's version rides along, so a control plane that ships a different
        // scanner gives every device one fresh answer carrying the new release.
        const agentRelease = getAgentRelease();
        const etag = `"${desired.version}${scannerEtagSuffix()}${scanToolsEtagSuffix()}${agentRelease ? `+agent-${agentRelease.releaseId}` : ""}"`;

        // A 304 must not swallow work. Collecting below is a write, so the
        // early return is only safe because a new action always bumps
        // `desiredStateVersion` in the same transaction that inserts it —
        // meaning an unchanged ETag really does mean "nothing to collect".
        if (request.headers["if-none-match"] === etag) {
          return HttpServerResponse.empty({ status: 304, headers: { etag } });
        }

        const collected = yield* collectPendingActions(db, identity.deviceId, new Date()).pipe(
          Effect.catchAll(() => Effect.succeed([])),
        );

        const settings = yield* pollSettingsFor(db, identity.orgId, undefined, desired.kind).pipe(
          Effect.orDie,
        );
        // A person's "scan now", while it is pending and scanning is on. Creating it bumped the
        // version, so this is a 200. An agent from before scan requests ignores the field.
        const scanRequest =
          VULNERABILITY_SCAN_POLL_KEY in settings
            ? yield* pendingScanRequestFor(db, identity.deviceId, new Date()).pipe(Effect.orDie)
            : null;
        const nixSnapshot = collected.some((row) => row.packageName.startsWith("nix:"))
          ? yield* readNixSnapshot(db, identity.orgId)
          : null;

        return HttpServerResponse.unsafeJson(
          {
            version: desired.version,
            ...(agentRelease ? { agentRelease } : {}),
            packages: desired.allowedPackages,
            settings,
            ...(scanRequest ? { scanRequest } : {}),
            pendingActions: collected.map((row) => {
              const nixpkgsCommit = nixpkgsCommitFor(row.packageName, row.versionPin, nixSnapshot);
              return {
                id: row.id,
                op: row.op,
                packageName: row.packageName,
                versionPin: row.versionPin,
                ...(nixpkgsCommit ? { nixpkgsCommit } : {}),
              };
            }),
          },
          { status: 200, headers: { etag } },
        );
      }),
    )
    .handle("report", ({ payload, request }) =>
      Effect.gen(function* () {
        const sessions = yield* AgentSessionToken;
        const eventBus = yield* EventBus;
        const directory = yield* DeviceDirectory;

        const token = bearerToken(request.headers.authorization);
        if (!token) {
          return yield* Effect.fail(new AgentUnauthorized({ reason: "missing_bearer_token" }));
        }
        const identity = yield* sessions
          .verify(token)
          .pipe(Effect.mapError((error) => new AgentUnauthorized({ reason: error.reason })));

        const device = yield* directory.findById(identity.deviceId);
        if (!device || device.orgId !== identity.orgId) {
          return yield* Effect.fail(new AgentUnauthorized({ reason: "device_not_found" }));
        }

        // Sleeping devices: never fake liveness. `lastVerifiedAt` records the
        // moment the control plane actually heard from this device, not when it wakes up
        // claiming to.
        const wasFirstSeen = device.lastVerifiedAt === null;
        const now = new Date();

        yield* directory.markVerified(device.id, now);

        // Only when the device actually measured it. An absent field means the agent
        // could not look, which must not be recorded as a measurement of zero.
        if (payload.volumeUsage) {
          yield* directory.recordVolumeUsage(device.id, payload.volumeUsage, now);
        }

        const identityFields = {
          orgId: identity.orgId,
          actorId: identity.deviceId,
          deviceId: identity.deviceId,
        };

        const db = yield* Db;
        const deviceService = yield* DeviceService;

        // Durable, idempotent evidence: retries after a lost report response cannot duplicate it.
        // Tier 1 is mandatory. Scope the observation identity to the authenticated device.
        for (const observation of payload.agentUpdate?.observations ?? []) {
          const event = makeEvent("device.agent_update", identityFields, {
            releaseId: observation.releaseId,
            oldVersion: observation.oldVersion,
            newVersion: observation.newVersion,
            status: observation.status,
            installedVersion: payload.agentVersion,
            desiredVersion: payload.agentUpdate?.desiredVersion ?? null,
            detail: observation.detail ?? null,
            // Only the daemon's carry it, so the agent's own events read as they always did.
            ...(observation.component === "tunnel_daemon"
              ? { component: "tunnel_daemon" as const }
              : {}),
          });
          const occurredAt = new Date(observation.observedAt);
          const hash = crypto
            .createHash("sha256")
            .update(`${identity.orgId}:${device.id}:${observation.id}`)
            .digest();
          let offset = 0;
          const eventTime = Number.isNaN(occurredAt.getTime())
            ? now.getTime()
            : occurredAt.getTime();
          yield* Effect.tryPromise(() =>
            db
              .insert(events)
              .values({
                ...event,
                id: ulid(eventTime, () => (hash[offset++ % hash.length] ?? 0) / 256),
                occurredAt: Number.isNaN(occurredAt.getTime()) ? now : occurredAt,
                recordedAt: now,
              })
              .onConflictDoNothing(),
          ).pipe(Effect.orDie);
        }

        yield* Effect.tryPromise(() =>
          db
            .update(devices)
            .set({
              agentUpdate: {
                installedVersion: payload.agentVersion,
                desiredVersion: payload.agentUpdate?.desiredVersion ?? null,
                releaseId: payload.agentUpdate?.releaseId ?? null,
                status: payload.agentUpdate?.status ?? "bootstrap_required",
              },
            })
            .where(eq(devices.id, device.id)),
        ).pipe(Effect.orDie);

        yield* recordHardeningBaseline(db, device.id, payload.hardeningBaseline);

        // Security posture (decision D9). Stored, and a change recorded as
        // `device.posture_changed`, here and not by the agent (invariant 12). Absent from an
        // older agent: the stored posture is left as it was. Logged, not fatal: the next
        // report compares again.
        if (payload.posture) {
          yield* recordReportedPosture(db, {
            orgId: identity.orgId,
            deviceId: device.id,
            reported: payload.posture,
            now,
          }).pipe(
            Effect.catchAll((error) =>
              Effect.logWarning(
                `report: failed to record posture for ${device.id}: ${error.message}`,
              ),
            ),
          );
        }

        // A physical device (a Mac) reports its apps and Homebrew packages, flagged with
        // `inventoryReported`. A Mac agent from before that sends an empty list it never read:
        // nothing is stored for it, because an empty list stored as one would read as "we
        // looked and found nothing". A Mac has no image, so no baseline is taken.
        const isCloud = (device.kind ?? "cloud") === "cloud";
        const inventoryRead = isCloud || payload.inventoryReported === true;

        // Persist the inventory. The baseline — what the image shipped with —
        // fills itself on the first report that arrives and is never rewritten;
        // see `recordReportedPackages` for why this is not keyed off
        // `wasFirstSeen`.
        if (inventoryRead) {
          yield* deviceService
            .recordReportedPackages({
              deviceId: device.id,
              installedPackages: payload.installedPackages,
              manuallyInstalledPackages: payload.manuallyInstalledPackages,
              declaredPackageVersions: payload.declaredPackageVersions,
              availablePackageVersions: payload.availablePackageVersions,
              observedAt: now,
              captureBaseline: isCloud,
            })
            .pipe(
              // Logged, not swallowed. A report that silently fails to store
              // anything leaves the packages table looking like a device that
              // never spoke, which is indistinguishable from a real problem.
              Effect.catchAll((error) =>
                Effect.logWarning(
                  `report: failed to store reported packages for ${device.id}: ${String(error.cause ?? error)}`,
                ),
              ),
            );
        }

        // Close out the actions this agent just ran, then give up on anything
        // it collected and never mentioned. The agent tells us what happened;
        // the events below are ours to write (invariant 12).
        const finished = yield* applyActionResults(
          db,
          device.id,
          (payload.actionResults ?? []).map((result) => ({
            id: result.id,
            outcome: result.outcome,
            detail: result.detail,
          })),
          now,
        ).pipe(Effect.catchAll(() => Effect.succeed([])));

        const expired = yield* expireStaleActions(db, device.id, now).pipe(
          Effect.catchAll(() => Effect.succeed([])),
        );

        const versionByAction = new Map(
          (payload.actionResults ?? []).map((result) => [result.id, result.installedVersion]),
        );
        // Whose Homebrew it was, on a Mac. Recorded only when the agent said.
        const osUserOf = (id: string) => {
          const osUser = payload.actionResults?.find((result) => result.id === id)?.osUser;
          return osUser ? { osUser } : {};
        };

        const actionEvents: DomainEvent[] = [
          ...finished.map((row) =>
            row.status === "succeeded"
              ? makeEvent("device.package_action_completed", identityFields, {
                  actionId: row.id,
                  packageName: row.packageName,
                  op: row.op,
                  installedVersion: versionByAction.get(row.id) ?? null,
                  ...osUserOf(row.id),
                })
              : makeEvent("device.package_action_failed", identityFields, {
                  actionId: row.id,
                  packageName: row.packageName,
                  op: row.op,
                  reason: row.failureReason ?? "the package manager reported a failure",
                  expired: false,
                  ...osUserOf(row.id),
                }),
          ),
          ...expired.map((row) =>
            makeEvent("device.package_action_failed", identityFields, {
              actionId: row.id,
              packageName: row.packageName,
              op: row.op,
              reason: "the agent collected this action and never reported back",
              expired: true,
            }),
          ),
        ];
        if (actionEvents.length > 0) {
          yield* eventBus.publish(actionEvents).pipe(Effect.orDie);
        }

        // Queue the installs this device's Ensure packages need, now that its inventory and
        // its finished actions are stored. The agent reports state; deciding what that state
        // calls for is the control plane's (invariant 12). Logged, not fatal: the next report
        // decides again.
        // On a Mac it considers `brew:` entries only, on a cloud device everything else.
        yield* deviceService
          .ensurePackages({ deviceId: device.id, orgId: identity.orgId, now })
          .pipe(
            Effect.catchAll((error) =>
              Effect.logWarning(
                `report: ensure packages failed for ${device.id}: ${String(
                  "cause" in error ? (error.cause ?? error) : error,
                )}`,
              ),
            ),
          );

        if (wasFirstSeen) {
          yield* eventBus
            .publish([
              makeEvent("device.first_seen", identityFields, {
                agentVersion: payload.agentVersion,
              }),
            ])
            .pipe(Effect.orDie);
        } else {
          const changes = detectChange(identity.deviceId, {
            // Unread (an older Mac agent): compared as unchanged, not as an empty list.
            installedPackages: inventoryRead ? payload.installedPackages : null,
            openPorts: payload.openPorts,
            runningAccessMethods: payload.configState.runningAccessMethods,
          });
          if (changes) {
            yield* eventBus
              .publish([makeEvent("device.state_reported", identityFields, { changes })])
              .pipe(Effect.orDie);
          }
        }

        // The scanner the device says it has. Compared with what was last stored, and a change
        // is recorded as `device.scanner_installed`. A failure is logged, not fatal: the next
        // report compares again, so nothing is lost by trying later.
        yield* recordReportedScanner(db, {
          orgId: identity.orgId,
          deviceId: device.id,
          previous: {
            scanner: device.scanner ?? null,
            scannerVersion: device.scannerVersion ?? null,
          },
          reported: payload.scanner,
        }).pipe(
          Effect.catchAll((error) =>
            Effect.logWarning(
              `report: failed to record scanner for ${device.id}: ${error.message}`,
            ),
          ),
        );

        // Apt sources and the org's approved repositories, as the device has them. Drift and
        // each repository put in place or gone are recorded here, not by the agent. Logged,
        // not fatal: the next report compares again.
        yield* recordReportedAptState(db, {
          orgId: identity.orgId,
          deviceId: device.id,
          aptSources: payload.aptSources,
          aptRepositoryIds: payload.aptRepositories,
        }).pipe(
          Effect.catchAll((error) =>
            Effect.logWarning(
              `report: failed to record apt state for ${device.id}: ${error.message}`,
            ),
          ),
        );

        // cargo-auditable and vulnix, the same way.
        yield* recordReportedScanTools(db, {
          orgId: identity.orgId,
          deviceId: device.id,
          previous: device.scanTools ?? null,
          reported: payload.scanTools,
        }).pipe(
          Effect.catchAll((error) =>
            Effect.logWarning(
              `report: failed to record scan tools for ${device.id}: ${error.message}`,
            ),
          ),
        );

        // A finished scan. Last on purpose, and NOT swallowed on failure: the agent keeps the
        // result until a report is acknowledged, so failing the request here is what makes it
        // send the scan again. Everything above has already been stored.
        if (payload.vulnerabilityScan) {
          yield* recordVulnerabilityScan(db, {
            orgId: identity.orgId,
            deviceId: device.id,
            report: payload.vulnerabilityScan,
            receivedAt: now,
          }).pipe(Effect.orDie);
        }

        return { acknowledged: true as const };
      }),
    ),
);
