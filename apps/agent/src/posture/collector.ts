/**
 * Device posture (decision D9): the security facts the agent reads on its own device and
 * sends in every report. Read-only. Nothing here changes the device.
 *
 * One small interface per OS. `linux.ts` is the only one so far; a darwin collector slots
 * in at `postureCollectorFor`. Each collector returns null for anything it cannot read,
 * and never throws: a posture that cannot be read must not stop the rest of the report.
 *
 * Two speeds. Most facts are cheap and read at most every `POSTURE_FACTS_INTERVAL_MS`.
 * Pending updates are slow (apt simulates a full upgrade; on a Mac `softwareupdate -l` takes
 * a minute), so they are read at most every `PENDING_UPDATES_INTERVAL_MS`, and again after
 * the agent ran a package action. The last reading is sent on every report.
 */
import {
  type DevicePosture,
  POSTURE_BOOLEAN_FIELDS,
  POSTURE_COUNT_FIELDS,
  POSTURE_COUNT_MAX,
  POSTURE_STRING_FIELDS,
  POSTURE_STRING_MAX,
  type PosturePlatform,
} from "@cloudable/contracts";
import { linuxPostureCollector } from "./linux";

export const POSTURE_FACTS_INTERVAL_MS = 10 * 60 * 1000;
export const PENDING_UPDATES_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface PendingUpdates {
  readonly pendingUpdates: number | null;
  readonly pendingSecurityUpdates: number | null;
}

export type PostureFacts = Omit<
  DevicePosture,
  "collectedAt" | "platform" | "pendingUpdates" | "pendingSecurityUpdates"
>;

export interface PostureCollector {
  readonly platform: PosturePlatform;
  /** The cheap facts. Null for each one that could not be read. */
  readFacts(): Promise<PostureFacts>;
  /** The slow one. Null counts when they could not be read. */
  readPendingUpdates(): Promise<PendingUpdates>;
}

/** The collector for this OS, or undefined where there is none yet. */
export function postureCollectorFor(platform: NodeJS.Platform): PostureCollector | undefined {
  if (platform === "linux") return linuxPostureCollector();
  // darwin: the Mac agent adds its collector here.
  return undefined;
}

const NO_PENDING_UPDATES: PendingUpdates = { pendingUpdates: null, pendingSecurityUpdates: null };

/**
 * Holds the posture to the bounds the control plane accepts. The report schema rejects the
 * whole report on a bad value, so a strange reading becomes null here instead: one odd
 * field must not cost the device its check-in.
 */
export function sanitizePosture(posture: DevicePosture): DevicePosture {
  const out: Record<string, unknown> = {
    collectedAt: posture.collectedAt,
    platform: posture.platform,
  };
  for (const field of POSTURE_BOOLEAN_FIELDS) {
    const value = posture[field];
    out[field] = typeof value === "boolean" ? value : null;
  }
  for (const field of POSTURE_STRING_FIELDS) {
    const value = posture[field];
    const trimmed = typeof value === "string" ? value.trim().slice(0, POSTURE_STRING_MAX) : "";
    out[field] = trimmed.length > 0 ? trimmed : null;
  }
  for (const field of POSTURE_COUNT_FIELDS) {
    const value = posture[field];
    out[field] =
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= POSTURE_COUNT_MAX
        ? value
        : null;
  }
  return out as unknown as DevicePosture;
}

export interface CachedPosture {
  (): Promise<DevicePosture | undefined>;
  /** Read pending updates again on the next call, e.g. after a package action. */
  invalidateUpdates(): void;
}

/**
 * Wraps a collector with the two intervals above. Returns undefined when there is no
 * collector for this OS: the report then carries no posture at all.
 */
export function cachedPosture(
  collector: PostureCollector | undefined,
  options: {
    now?: () => number;
    factsIntervalMs?: number;
    updatesIntervalMs?: number;
  } = {},
): CachedPosture {
  const now = options.now ?? Date.now;
  const factsIntervalMs = options.factsIntervalMs ?? POSTURE_FACTS_INTERVAL_MS;
  const updatesIntervalMs = options.updatesIntervalMs ?? PENDING_UPDATES_INTERVAL_MS;
  let facts: { at: number; value: PostureFacts } | null = null;
  let updates: { at: number; value: PendingUpdates } | null = null;
  let collectedAt = new Date(now()).toISOString();

  const read = (async () => {
    if (!collector) return undefined;
    const factsDue = !facts || now() - facts.at >= factsIntervalMs;
    const updatesDue = !updates || now() - updates.at >= updatesIntervalMs;
    const [nextFacts, nextUpdates] = await Promise.all([
      factsDue ? collector.readFacts().catch(() => null) : Promise.resolve(facts?.value ?? null),
      updatesDue
        ? collector.readPendingUpdates().catch(() => NO_PENDING_UPDATES)
        : Promise.resolve(updates?.value ?? NO_PENDING_UPDATES),
    ]);
    if (factsDue && nextFacts) facts = { at: now(), value: nextFacts };
    if (updatesDue) updates = { at: now(), value: nextUpdates };
    if (factsDue || updatesDue) collectedAt = new Date(now()).toISOString();
    if (!facts) return undefined;
    return sanitizePosture({
      collectedAt,
      platform: collector.platform,
      ...facts.value,
      ...(updates?.value ?? NO_PENDING_UPDATES),
    });
  }) as CachedPosture;
  read.invalidateUpdates = () => {
    updates = null;
  };
  return read;
}
