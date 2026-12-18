import type { AppCopies } from "@cloudable/contracts";
import { useQuery } from "@tanstack/react-query";

import {
  type ManifestHistoryEntry,
  type ManifestHistoryState,
  devicesKeys,
  getDeviceManifestHistory,
} from "@/api/devices";
import { listPeople as listPeopleDirectory } from "@/api/people-directory";
import { ActorCell } from "@/components/actor-cell";
import { Freshness } from "@/components/freshness";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { PACKAGE_SETTING_LABELS } from "@/lib/package-setting";
import { DevicePackagesTable } from "@/routes/devices/device-packages-table";

/**
 * The device layer of the package manifest, and the record of every change to it.
 *
 * Three different edits live here and are deliberately not collapsed into one
 * control, because they resolve differently:
 *
 * - **Override** changes the version of an entry inherited from the org. The
 *   org still declares the package; this device just wants a different pin.
 * - **Remove** deletes this device's own row. If the org declares the
 *   package, it comes straight back as inherited — removal means "stop
 *   overriding", not "get rid of it".
 * - **Exclude** writes a row saying the package must not be on this device,
 *   which beats the org's entry. An excluded package is not part of the
 *   declared install set, so if it turns up installed it reads as undeclared
 *   software and surfaces as drift.
 *
 * Pinning is not offered here. A pin means "cannot be overridden below" and
 * nothing sits below a device, so it belongs to the org
 * (`routes/organisation/org-package-manifest-card.tsx`). The server still
 * rejects a device edit that collides with an org pin.
 *
 * The table itself lives in `device-packages-table.tsx`; this tab is the
 * table and the change history.
 */
export function DeviceManifestTab({
  deviceId,
  profileId,
  canEditManifest,
  canRequestActions,
  isMac = false,
  appCopies = null,
}: {
  deviceId: string;
  /** The device's profile, whose entries it inherits between the org's and its own. */
  profileId: string | null;
  /** Changing what the device may have: admin only. */
  canEditManifest: boolean;
  /** Asking for an install or a removal: the owner or an admin. Installs wait for an approver. */
  canRequestActions: boolean;
  /** A Mac: its apps (read-only) and Homebrew packages. */
  isMac?: boolean;
  /** A Mac's apps found at more than one path, from its posture. */
  appCopies?: readonly AppCopies[] | null;
}) {
  const historyQuery = useQuery({
    queryKey: devicesKeys.manifestHistory(deviceId),
    queryFn: () => getDeviceManifestHistory(deviceId),
  });

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Packages</CardTitle>
          <CardDescription>
            {isMac
              ? "What this Mac is allowed to have, and what it has: its apps (mac:) and Homebrew packages (brew:). Each entry comes from the org, the device's profile, or the device itself. Cloudable reads a Mac's apps. It installs and removes only Homebrew packages, when a person asks or an Ensure setting needs it."
              : "What this device is allowed to have, and what it actually has. Each package comes from the org, the device's profile, or the device itself. Installing and removing happen on the device's next check-in."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <DevicePackagesTable
            deviceId={deviceId}
            profileId={profileId}
            canEditPermission={canEditManifest}
            canRequestActions={canRequestActions}
            isMac={isMac}
            appCopies={appCopies}
          />
        </CardContent>
      </Card>

      <ManifestHistoryCard
        isPending={historyQuery.isPending}
        isError={historyQuery.isError}
        entries={historyQuery.data ?? []}
      />
    </div>
  );
}

/** Renders one side of a change the way the audit summary does. */
export function describeState(state: ManifestHistoryState | null): string {
  if (state === null) return "not declared";
  if (state.excluded) return "excluded";
  const version = state.versionPin ?? "any version";
  const parts = [state.locked ? `${version}, locked` : version];
  if (state.partOf) parts.push(`part of ${state.partOf}`);
  if (state.setting && state.setting !== "allowed") {
    parts.push(PACKAGE_SETTING_LABELS[state.setting]);
  }
  return parts.join(", ");
}

function ManifestHistoryCard({
  isPending,
  isError,
  entries,
}: {
  isPending: boolean;
  isError: boolean;
  entries: ManifestHistoryEntry[];
}) {
  // Same query key the detail page and the add-device dialog already use for
  // this lookup, so it shares their cache entry rather than refetching.
  const { data: people } = useQuery({
    queryKey: ["people-directory"],
    queryFn: listPeopleDirectory,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Manifest history</CardTitle>
        <CardDescription>
          Every recorded change to what this device is declared to run, newest first. Changes to the
          org and to the device's profile are included: they change what this device resolves to.
        </CardDescription>
      </CardHeader>
      {/* Capped rather than stretched: the card ends where its content does, and a long
          history scrolls inside itself instead of pushing the page. */}
      <CardContent className="max-h-[60vh] overflow-y-auto">
        {isPending && <Skeleton className="h-4 w-48" />}
        {isError && <p className="text-sm text-destructive">Failed to load manifest history.</p>}
        {!isPending && !isError && entries.length === 0 && (
          <p className="text-sm text-muted-foreground">No recorded changes yet.</p>
        )}
        <div className="flex flex-col">
          {entries.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 py-2 last:border-b-0"
            >
              <span className="text-sm font-medium">{entry.packageName}</span>
              <Badge variant="outline">{entry.scope}</Badge>
              <span className="font-mono text-xs text-muted-foreground">
                {describeState(entry.previous)} → {describeState(entry.current)}
              </span>
              <div className="ml-auto flex items-center gap-3">
                <ActorCell entry={entry} people={people} />
                <Freshness occurredAt={entry.occurredAt} recordedAt={entry.recordedAt} />
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
