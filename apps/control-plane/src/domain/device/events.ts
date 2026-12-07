import type { DomainEvent, DeviceEvent } from "@cloudable/events";
import type { DeviceLastKnownState, DeviceReportedState } from "./types";

export interface DeriveEventsContext {
  orgId: string;
  deviceId: string;
  correlationId: string;
  occurredAt: Date;
}

/** Order-independent equality for the two undeclared-package lists. */
function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

/**
 * Diffs `previous` (the control plane's last-known state for a device)
 * against `reported` (what the agent just reported) and returns the
 * `DeviceEvent`s that fact warrants — the server-side "diff-and-emit"
 * pattern where the control plane derives events and the agent
 * never submits them itself.
 *
 * Pure and I/O-free by design: no Effect, no Db, no EventBus. That's
 * deliberate — this is meant to be a drop-in for anywhere that has a
 * before/after device-state pair, including
 * `services/reconcile-diff.ts`, the reconcile loop, and the agent
 * `/report` handler.
 *
 * Rules (all required — see this file's colocated test for the full table):
 * - `previous === undefined` (this device has never reported before):
 *   emit `device.first_seen` and nothing else, even if `reported` would
 *   otherwise look drifted or degraded. There is no "previous" to diff
 *   against yet.
 * - `device.state_reported` is emitted with a `changes` payload only when
 *   something in `reported` actually differs from `previous` — never on a
 *   no-op report: successful no-op
 *   reconciles would otherwise dominate the catalogue.
 * - `device.drift_detected` is emitted when `reported.undeclaredPackages`
 *   is non-empty AND that set differs from `previous.undeclaredPackages` —
 *   i.e. only on a *change* in the drift set (new drift appearing, or an
 *   already-drifted device's drift set changing), never on every report
 *   while the same drift persists unchanged.
 * - `device.drift_resolved` is emitted when `previous.undeclaredPackages`
 *   was non-empty and `reported.undeclaredPackages` is now empty.
 * - `runningAccessMethods` (the config-state half of what the agent reports, alongside
 *   `packagesHash`) folds into `device.state_reported`'s `changes` the
 *   same way the other snapshot fields do — order-independent, and only
 *   when the set actually differs from `previous`. No dedicated
 *   drift/undeclared concept for it yet (no desired-state setting exists
 *   to diff against) — see `types.ts`'s doc comment on the field.
 *
 * `id` and `recordedAt` on the returned events are placeholders (empty
 * string / `ctx.occurredAt`), present only to satisfy `DomainEvent`'s type.
 * Per `EventBus.publish`'s doc comment, it assigns the real ULID and
 * `recordedAt` unconditionally on every event it's given, overwriting
 * whatever is here — `deriveEvents` itself never sets them for real.
 */
export function deriveEvents(
  previous: DeviceLastKnownState | undefined,
  reported: DeviceReportedState,
  ctx: DeriveEventsContext,
): DomainEvent[] {
  const envelope = {
    id: "",
    occurredAt: ctx.occurredAt,
    recordedAt: ctx.occurredAt,
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
    correlationId: ctx.correlationId,
    // The agent's device identity is the actor for every event derived
    // from one of its reports — attestation yields a device
    // identity, and there's no separate agent-principal concept yet.
    actorType: "agent" as const,
    actorId: ctx.deviceId,
  };

  if (previous === undefined) {
    return [
      {
        ...envelope,
        schemaVersion: 1,
        type: "device.first_seen",
        payload: { agentVersion: reported.agentVersion },
      },
    ];
  }

  const events: DomainEvent[] = [];

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (previous.state !== reported.state) {
    changes.state = { from: previous.state, to: reported.state };
  }
  if (previous.packagesHash !== reported.packagesHash) {
    changes.packagesHash = { from: previous.packagesHash, to: reported.packagesHash };
  }
  if (previous.externalResourceId !== reported.externalResourceId) {
    changes.externalResourceId = {
      from: previous.externalResourceId,
      to: reported.externalResourceId,
    };
  }
  const undeclaredChanged = !sameStringSet(
    previous.undeclaredPackages,
    reported.undeclaredPackages,
  );
  if (undeclaredChanged) {
    changes.undeclaredPackages = {
      from: previous.undeclaredPackages,
      to: reported.undeclaredPackages,
    };
  }
  // Config state, diffed the same way as `undeclaredPackages` above —
  // an order-independent set — rather than `packagesHash`'s hash-equality, since
  // this list is small enough that comparing it directly is cheap and, unlike a
  // hash, keeps the actual before/after values in the `changes` payload below.
  if (!sameStringSet(previous.runningAccessMethods, reported.runningAccessMethods)) {
    changes.runningAccessMethods = {
      from: previous.runningAccessMethods,
      to: reported.runningAccessMethods,
    };
  }

  if (Object.keys(changes).length > 0) {
    events.push({
      ...envelope,
      schemaVersion: 1,
      type: "device.state_reported",
      payload: { changes },
    });
  }

  const wasDrifted = previous.undeclaredPackages.length > 0;
  const isDrifted = reported.undeclaredPackages.length > 0;

  if (isDrifted && undeclaredChanged) {
    events.push({
      ...envelope,
      schemaVersion: 1,
      type: "device.drift_detected",
      payload: {
        undeclaredPackages: reported.undeclaredPackages,
        // Port drift isn't modeled by `DeviceReportedState` yet (this unit
        // only tracks package drift) — reported empty until a future unit
        // adds it, rather than omitted, since the payload type requires it.
        undeclaredPorts: [],
      },
    });
  } else if (wasDrifted && !isDrifted) {
    events.push({
      ...envelope,
      schemaVersion: 1,
      type: "device.drift_resolved",
      payload: {
        removed: previous.undeclaredPackages,
        // No approval flow is wired to drift resolution yet — unit 1/8
        // will thread the real approval id through once one exists.
        approvalId: null,
      },
    });
  }

  return events;
}

// --- Below: device lifecycle event builders (unit 2 — creation/ownership/setting-change) ---

type ActorType = "person" | "system" | "agent" | "idp";

interface ActorContext {
  actorType: ActorType;
  actorId: string;
}

export interface DeviceCreatedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  name: string;
  provider: "azure" | "docker" | "fake";
  region: string | null;
  size: string;
  image: string;
  profileId?: string | null;
  occurredAt?: Date;
}

/**
 * `id`/`recordedAt` are placeholders — `EventBus.publish` (see
 * `apps/control-plane/src/services/EventBus.ts`) unconditionally assigns a
 * fresh ULID and timestamp to every event it appends, regardless of what a
 * caller passes. Derivation stays pure; only `EventBus` touches the store.
 */
const PLACEHOLDER_ID = "";
const PLACEHOLDER_RECORDED_AT = new Date(0);

export function deviceCreatedEvent(input: DeviceCreatedInput): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.created",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: {
      name: input.name,
      provider: input.provider,
      region: input.region,
      size: input.size,
      image: input.image,
      profileId: input.profileId ?? null,
    },
  };
}

export interface DeviceProfileAssignedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  profileId: string | null;
  previousProfileId: string | null;
  occurredAt?: Date;
}

export function deviceProfileAssignedEvent(input: DeviceProfileAssignedInput): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.profile_assigned",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: { profileId: input.profileId, previousProfileId: input.previousProfileId },
  };
}

export interface DeviceOwnerAssignedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  personId: string;
  previousPersonId: string | null;
  occurredAt?: Date;
}

/**
 * A device always has exactly one owner. Emitted
 * alongside `device.created` (with `previousPersonId: null`) since
 * `DeviceService.create` requires an owner up front, and again on any
 * future ownership transfer.
 */
export function deviceOwnerAssignedEvent(input: DeviceOwnerAssignedInput): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.owner_assigned",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: { personId: input.personId, previousPersonId: input.previousPersonId },
  };
}

export interface DeviceProvisioningFailedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  stage: string;
  error: string;
  occurredAt?: Date;
}

/**
 * Emitted whenever a provisioning attempt (create, or a future
 * reconcile/upgrade path) leaves a device in the `"error"` state — the
 * detail behind that state that `devices.lastError` also carries on the
 * row itself, so it survives in the append-only event log even after a
 * later successful attempt clears the row's own `lastError`.
 */
export function deviceProvisioningFailedEvent(
  input: DeviceProvisioningFailedInput,
): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.provisioning_failed",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: { stage: input.stage, error: input.error },
  };
}

export interface DeviceDriftDetectedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  undeclaredPackages: ReadonlyArray<string>;
  occurredAt?: Date;
}

/**
 * Emitted by the reconcile loop (`reconcile/persist-result.ts`) when a live
 * reconcile pass observes packages running that aren't in the declared
 * manifest. Deliberately simpler than `deriveEvents`'s own
 * `device.drift_detected` emission (`./events.ts`'s `deriveEvents`, used by
 * the agent `/report` path via `services/reconcile-diff.ts`): that one only
 * fires on a *change* in the drift set, because it has a real previous
 * snapshot (`devices.lastReportedState`) to diff against. A live Azure
 * reconcile pass has no such snapshot — `ProvisioningService`'s `reconcile()`
 * doesn't report `packagesHash`/`runningAccessMethods`, so this deliberately
 * doesn't try to reuse `deriveEvents` (forcing that shape would mean
 * fabricating a fake `runningAccessMethods: []` on every pass, which would
 * falsely read as "access methods were just removed" against whatever the
 * agent's own last report actually said). `undeclaredPorts` is always empty
 * here for the same honest reason `deriveEvents` documents: this signal
 * never observes ports at all, not that none are open.
 */
export function deviceDriftDetectedEvent(input: DeviceDriftDetectedInput): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.drift_detected",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: { undeclaredPackages: [...input.undeclaredPackages], undeclaredPorts: [] },
  };
}

export interface DeviceSettingChangedInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  /** The manifest/setting key, e.g. a package name. */
  key: string;
  previous: unknown;
  current: unknown;
  /** The scope level whose value this change now overrides (or "none"). */
  overridesLevel: string;
  occurredAt?: Date;
}

export function deviceSettingChangedEvent(input: DeviceSettingChangedInput): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.setting_changed",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: {
      key: input.key,
      previous: input.previous,
      current: input.current,
      overridesLevel: input.overridesLevel,
    },
  };
}

export interface PackageActionEventInput extends ActorContext {
  deviceId: string;
  orgId: string;
  correlationId: string;
  actionId: string;
  packageName: string;
  op: "install" | "uninstall";
  occurredAt?: Date;
}

/**
 * The three package-action events.
 *
 * These are the first events recording Cloudable asking a device to change
 * itself, so they carry the actionId throughout: a request, its outcome and
 * any failure are one story, and an auditor should be able to join them
 * without inferring from timestamps.
 *
 * Built here rather than in the agent, always. The agent reports what
 * happened; the control plane decides what that means and writes it
 * (invariant 12).
 */
export function devicePackageActionRequestedEvent(
  input: PackageActionEventInput & {
    versionPin: string | null;
    trigger?: "person" | "ensure_installed" | "ensure_latest";
    ensureReason?: "missing" | "outdated" | "pin_mismatch";
    fromVersion?: string | null;
    toVersion?: string | null;
  },
): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.package_action_requested",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: {
      actionId: input.actionId,
      packageName: input.packageName,
      op: input.op,
      versionPin: input.versionPin,
      ...(input.trigger ? { trigger: input.trigger } : {}),
      ...(input.ensureReason ? { ensureReason: input.ensureReason } : {}),
      ...(input.fromVersion !== undefined ? { fromVersion: input.fromVersion } : {}),
      ...(input.toVersion !== undefined ? { toVersion: input.toVersion } : {}),
    },
  };
}

export function devicePackageActionCompletedEvent(
  input: PackageActionEventInput & { installedVersion: string | null },
): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.package_action_completed",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: {
      actionId: input.actionId,
      packageName: input.packageName,
      op: input.op,
      installedVersion: input.installedVersion,
    },
  };
}

export function devicePackageActionFailedEvent(
  input: PackageActionEventInput & { reason: string; expired: boolean },
): DeviceEvent {
  return {
    id: PLACEHOLDER_ID,
    type: "device.package_action_failed",
    occurredAt: input.occurredAt ?? new Date(),
    recordedAt: PLACEHOLDER_RECORDED_AT,
    orgId: input.orgId,
    actorType: input.actorType,
    actorId: input.actorId,
    deviceId: input.deviceId,
    correlationId: input.correlationId,
    schemaVersion: 1,
    payload: {
      actionId: input.actionId,
      packageName: input.packageName,
      op: input.op,
      reason: input.reason,
      expired: input.expired,
    },
  };
}
