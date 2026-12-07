export interface SettingRow<T = unknown> {
  scopeType: "org" | "profile" | "device";
  scopeId: string;
  key: string;
  value: T;
  source: "org" | "profile" | "device";
}
export interface ResolvedSetting<T = unknown> {
  key: string;
  value: T;
  source: SettingRow<T>["source"];
  resolvedFromScopeId: string;
}

/**
 * The chain one device resolves through: org → base profile → profile → device. A base
 * profile's rows are `scopeType: "profile"` like any profile's; `baseProfileId` says which
 * profile row sits above the device's own profile. See docs/inheritance.md.
 */
export interface SettingChain {
  orgId: string;
  profileId?: string | null;
  /** The base the device's profile extends, if any. Ignored without a `profileId`. */
  baseProfileId?: string | null;
  deviceId: string;
}

/** The profile ids in a chain, nearest the device first: the profile, then its base. */
export function chainProfileIds(chain: {
  profileId?: string | null;
  baseProfileId?: string | null;
}): string[] {
  if (!chain.profileId) return [];
  return chain.baseProfileId ? [chain.profileId, chain.baseProfileId] : [chain.profileId];
}

/** Lowest level wins: device, then the profile, then its base, then the org. */
export function resolveSetting<T>(
  key: string,
  rows: ReadonlyArray<SettingRow<T>>,
  chain: SettingChain,
): ResolvedSetting<T> | undefined {
  const byScope = (scopeType: SettingRow["scopeType"], scopeId: string) =>
    rows.find((r) => r.key === key && r.scopeType === scopeType && r.scopeId === scopeId);
  const device = byScope("device", chain.deviceId);
  if (device)
    return {
      key,
      value: device.value,
      source: device.source,
      resolvedFromScopeId: chain.deviceId,
    };
  for (const profileId of chainProfileIds(chain)) {
    const row = byScope("profile", profileId);
    if (row) return { key, value: row.value, source: row.source, resolvedFromScopeId: profileId };
  }
  const org = byScope("org", chain.orgId);
  return org
    ? { key, value: org.value, source: org.source, resolvedFromScopeId: chain.orgId }
    : undefined;
}
