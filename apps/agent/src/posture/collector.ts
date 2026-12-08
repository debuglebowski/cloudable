/**
 * Device posture (decision D9): the security facts the agent reads on its own device and
 * sends in every report. Read-only. Nothing here changes the device.
 *
 * One small interface per OS: `linux.ts` and `darwin.ts`, picked by `postureCollectorFor`.
 * Each collector returns null for anything it cannot read, and never throws: a posture that
 * cannot be read must not stop the rest of the report.
 *
 * Two speeds. Most facts are cheap and read at most every `POSTURE_FACTS_INTERVAL_MS`.
 * Pending updates are slow (apt simulates a full upgrade; on a Mac `softwareupdate --list`
 * takes a minute), so they are read at most every `PENDING_UPDATES_INTERVAL_MS` (a collector
 * may ask for longer), and again after the agent ran a package action. The last reading is
 * sent on every report.
 *
 * A slow read never holds up a report. Pending updates run in the background: a report waits
 * for them at most `UPDATES_WAIT_MS`, then goes out with the previous count, and the new count
 * rides on a later report. Every command also has its own time limit (`command.ts`).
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
import { darwinPostureCollector } from "./darwin";
import { linuxPostureCollector } from "./linux";

export const POSTURE_FACTS_INTERVAL_MS = 10 * 60 * 1000;
export const PENDING_UPDATES_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** How long a report waits for a pending-updates read that is under way. */
export const UPDATES_WAIT_MS = 5_000;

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
  /** Overrides `PENDING_UPDATES_INTERVAL_MS` for an OS where the read is slower or costlier. */
  readonly pendingUpdatesIntervalMs?: number;
  /** The cheap facts. Null for each one that could not be read. */
  readFacts(): Promise<PostureFacts>;
  /** The slow one. Null counts when they could not be read. */
  readPendingUpdates(): Promise<PendingUpdates>;
}

/** The collector for this OS, or undefined where there is none yet. */
export function postureCollectorFor(platform: NodeJS.Platform): PostureCollector | undefined {
  if (platform === "linux") return linuxPostureCollector();
  if (platform === "darwin") return darwinPostureCollector();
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

/** Resolves when `promise` settles or after `ms`, whichever is first. Never rejects. */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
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
    /** How long one call waits for a pending-updates read under way. */
    updatesWaitMs?: number;
  } = {},
): CachedPosture {
  const now = options.now ?? Date.now;
  const factsIntervalMs = options.factsIntervalMs ?? POSTURE_FACTS_INTERVAL_MS;
  const updatesIntervalMs =
    options.updatesIntervalMs ?? collector?.pendingUpdatesIntervalMs ?? PENDING_UPDATES_INTERVAL_MS;
  const updatesWaitMs = options.updatesWaitMs ?? UPDATES_WAIT_MS;
  let facts: { at: number; value: PostureFacts } | null = null;
  let updates: { at: number; value: PendingUpdates } | null = null;
  let updatesInFlight: Promise<void> | null = null;
  // Bumped by `invalidateUpdates`, so a read started before it cannot count as the fresh one.
  let updatesGeneration = 0;
  let collectedAt = new Date(now()).toISOString();

  const startUpdatesRead = (c: PostureCollector): Promise<void> => {
    const generation = updatesGeneration;
    const startedAt = now();
    const run = c
      .readPendingUpdates()
      .catch(() => NO_PENDING_UPDATES)
      .then((value) => {
        if (generation === updatesGeneration) {
          updates = { at: startedAt, value };
          collectedAt = new Date(now()).toISOString();
        }
      })
      .finally(() => {
        if (updatesInFlight === run) updatesInFlight = null;
      });
    updatesInFlight = run;
    return run;
  };

  const read = (async () => {
    if (!collector) return undefined;
    const factsDue = !facts || now() - facts.at >= factsIntervalMs;
    const updatesDue = !updates || now() - updates.at >= updatesIntervalMs;
    // At most one pending-updates read at a time, however slow it is.
    const pending =
      updatesInFlight ?? (updatesDue ? startUpdatesRead(collector) : Promise.resolve());
    const [nextFacts] = await Promise.all([
      factsDue ? collector.readFacts().catch(() => null) : Promise.resolve(facts?.value ?? null),
      waitAtMost(pending, updatesWaitMs),
    ]);
    if (factsDue && nextFacts) {
      facts = { at: now(), value: nextFacts };
      collectedAt = new Date(now()).toISOString();
    }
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
    updatesGeneration += 1;
    updatesInFlight = null;
  };
  return read;
}
