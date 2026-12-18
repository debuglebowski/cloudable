import { type DeviceAction, canAdminister } from "@cloudable/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import {
  CalendarPlus,
  Clock,
  Cloud,
  Cpu,
  Disc,
  FolderSearch,
  Hash,
  History,
  KeyRound,
  Laptop,
  Layers,
  Lock,
  LockOpen,
  type LucideIcon,
  MapPin,
  TriangleAlert,
  User,
  UserPlus,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { type ArchivedSnapshot, useDeviceSnapshots } from "@/api/archive";
import { SEVERITY_VARIANT, daysOpen, useComplianceChecks } from "@/api/audit";
import { type Device, devicesKeys, getDevice, isDeviceStale, setDevicePower } from "@/api/devices";
import type { DirectoryPerson } from "@/api/people-directory";
import { listPeople as listPeopleDirectory } from "@/api/people-directory";
import { useProfile } from "@/api/profiles";
import { ControlStatus } from "@/components/control-status";
import { Freshness } from "@/components/freshness";
import { OsIcon } from "@/components/os-icon";
import { PageLoader } from "@/components/page-loader";
import { TableHeaderIcon } from "@/components/table-header-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorWords } from "@/lib/api-client";
import { useRoleSubject } from "@/lib/role";
import { LegalHoldDialog } from "@/routes/archive/legal-hold-dialog";
import { RestoreDialog } from "@/routes/archive/restore-dialog";
import { RetentionStatus, formatDate, formatSnapshotSize } from "@/routes/archive/snapshot-format";
import { useInspectSnapshot } from "@/routes/archive/use-inspect-snapshot";

import { ArchiveDeviceDialog } from "./archive-device-dialog";
import { BrowseFilesDialog } from "./browse-files-dialog";
import { ConnectTerminalDialog } from "./connect-terminal-dialog";
import {
  DeviceActivityPanel,
  DeviceActivityToolbar,
  useDeviceActivityState,
} from "./device-activity-tab";
import { DeviceComputeCard } from "./device-compute-card";
import { DeviceEnrollmentCard } from "./device-enrollment-card";
import {
  DEVICE_KIND_LABEL,
  type DeviceDetailTab,
  canDo,
  canMarkFound,
  canReportLost,
  deviceStateLabel,
  isLost,
  visibleDetailTabs,
} from "./device-kind";
import { DeviceManifestTab } from "./device-manifest-tab";
import { DevicePostureCard } from "./device-posture-card";
import { DeviceProfileDialog } from "./device-profile-dialog";
import { DeviceSessionsTab } from "./device-sessions-tab";
import { ARCHIVED_DEVICE_STATES, DEVICE_STATE_BADGE_VARIANT } from "./device-state";
import { DeviceVulnerabilitiesTab } from "./device-vulnerabilities-tab";
import { MarkFoundDialog, ReportLostDialog } from "./lost-mac-dialogs";
import { ResizeDeviceDialog } from "./resize-device-dialog";
import { RestartDeviceDialog } from "./restart-device-dialog";
import { StopDeviceDialog } from "./stop-device-dialog";
import { UpgradeDeviceDialog } from "./upgrade-device-dialog";

const SNAPSHOT_TRIGGER_LABEL: Record<ArchivedSnapshot["trigger"], string> = {
  archive: "Archive",
  upgrade: "Pre-upgrade",
  manual: "Manual",
};

/** Right-rail key/value line — this page's only detail view today, so this stays a
 * local helper rather than a shared component (see collapsible-section.tsx's own
 * comment on the same tradeoff). Extract if a second detail page needs it.
 *
 * `icon` names the field's kind, same convention as `TableHeaderIcon` on the list
 * pages' column headers (company.png's rail rows each carry the same small muted
 * glyph before "Parent company"/"Invoices"/"Website Domain") — and reuses the exact
 * same icon per field as the Devices table header (Region/Size/Image/Last
 * verified), so the two views of the same data stay visually paired. */
function PropertyRow({
  icon,
  label,
  value,
}: {
  icon: LucideIcon;
  label: string;
  value: React.ReactNode;
}) {
  return (
    // min-w-0 and break-words: a long email wraps inside its column instead of running out of
    // the card.
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <TableHeaderIcon icon={icon} />
        {label}
      </dt>
      <dd className="break-words text-sm">{value}</dd>
    </div>
  );
}

type DetailTab = DeviceDetailTab;

const TAB_LABEL: Record<DetailTab, string> = {
  properties: "Properties",
  manifest: "Manifest",
  compliance: "Compliance",
  vulnerabilities: "Vulnerabilities",
  sessions: "Sessions",
  snapshots: "Snapshots",
  activity: "Activity",
};

function formatDateTime(iso: string | null | undefined): string {
  return iso
    ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "—";
}

/** "Not reporting" next to a last check-in, on the threshold for this kind of device. */
function LastVerified({ device }: { device: Device }) {
  if (!device.lastVerifiedAt) {
    return (
      <span className="text-xs text-muted-foreground">
        {device.kind === "physical" ? "no check-in yet" : "not yet verified"}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      {/* Same single-timestamp simplification as the list page — see its comment. */}
      <Freshness occurredAt={device.lastVerifiedAt} recordedAt={device.lastVerifiedAt} />
      {isDeviceStale(device.lastVerifiedAt, device.kind) && (
        <Badge variant="stale">Not reporting</Badge>
      )}
    </span>
  );
}

/**
 * What Cloudable knows about a Mac: what the agent reported, who added it and when. Nothing
 * here comes from a cloud provider. Facts stay empty until the agent first checks in.
 */
function MacIdentityRows({
  device,
  people,
}: {
  device: Device;
  people: DirectoryPerson[] | undefined;
}) {
  const facts = device.physical;
  const addedBy = facts?.enrolledByPersonId
    ? (people?.find((person) => person.id === facts.enrolledByPersonId)?.email ??
      facts.enrolledByPersonId)
    : "—";
  const reported = (value: string | null | undefined) =>
    value ?? <span className="text-xs text-muted-foreground">not reported yet</span>;
  return (
    <>
      <PropertyRow icon={Hash} label="Serial number" value={reported(facts?.serialNumber)} />
      <PropertyRow icon={Laptop} label="Model" value={reported(facts?.model)} />
      <PropertyRow icon={Disc} label="macOS version" value={reported(facts?.osVersion)} />
      <PropertyRow icon={UserPlus} label="Added by" value={addedBy} />
      <PropertyRow icon={CalendarPlus} label="Added on" value={formatDateTime(device.createdAt)} />
      <PropertyRow
        icon={KeyRound}
        label="Agent enrolled"
        value={
          facts?.enrolledAt ? (
            formatDateTime(facts.enrolledAt)
          ) : (
            <span className="text-xs text-muted-foreground">not yet</span>
          )
        }
      />
      <PropertyRow icon={Clock} label="Last check-in" value={<LastVerified device={device} />} />
      {facts?.lostAt && (
        <PropertyRow
          icon={TriangleAlert}
          label="Lost since"
          value={<span className="text-destructive">{formatDateTime(facts.lostAt)}</span>}
        />
      )}
    </>
  );
}

// Stable (non-index) keys for the seven-check loading skeleton — this app's v1 checks
// never reorder, but a plain array index survives biome's own line-wrapping less reliably
// than a fixed key set does.
const COMPLIANCE_SKELETON_KEYS = [
  "skel-1",
  "skel-2",
  "skel-3",
  "skel-4",
  "skel-5",
  "skel-6",
  "skel-7",
];

/**
 * Detail is a sub-route (`/devices/$deviceId`), not an expandable row: the tabs below carry
 * their own queries and editing surfaces — the Manifest tab alone has a package editor and its
 * own change history (`./device-manifest-tab.tsx`) — which reads better behind a real URL and
 * back button than packed into a table row.
 */
/**
 * What a non-restorable snapshot shows in place of the Restore action.
 *
 * Three distinct states, kept distinct because they mean different things to whoever is
 * reading: nothing was ever captured, the data was deleted on schedule, or the data went
 * away early and nobody knows why. The full sentence is on the `title`; this is the part
 * that has to fit in a column.
 */
const SNAPSHOT_UNAVAILABLE_LABEL: Record<string, string> = {
  empty: "Nothing captured",
  expired: "Data expired",
  data_missing: "Data missing",
};

export function DeviceDetailPage() {
  const { deviceId } = useParams({ from: "/devices/$deviceId" });

  const deviceQuery = useQuery({
    queryKey: devicesKeys.detail(deviceId),
    queryFn: () => getDevice(deviceId),
    // A stop or start takes a few minutes on Azure. Keep looking until it is done.
    refetchInterval: (query) => (query.state.data?.powerTransition ? 5_000 : false),
  });
  const queryClient = useQueryClient();
  const startMutation = useMutation({
    mutationFn: () => setDevicePower(deviceId, "start"),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.detail(deviceId) });
      void queryClient.invalidateQueries({ queryKey: devicesKeys.lists() });
    },
    onError: (error) => {
      toast.error(errorWords(error, "The device could not be started."));
    },
  });
  // What this person may do here (see `@cloudable/contracts` roles.ts). The control plane
  // decides for real; this only hides what would be refused.
  const subject = useRoleSubject();
  const isAdmin = subject !== undefined && canAdminister(subject);
  // Also hides what does not apply to this kind of device: a Mac has no power, restart,
  // resize, upgrade, snapshots or live access (`deviceActionAppliesTo`).
  const can = (action: DeviceAction) => canDo(subject, deviceQuery.data, action);
  // Same query key `add-device-dialog.tsx` already uses for this exact directory lookup —
  // shares its cache entry rather than fetching the same list twice under two keys.
  const peopleQuery = useQuery({
    queryKey: ["people-directory"],
    queryFn: listPeopleDirectory,
  });
  // Org-wide endpoint — no per-device compliance API exists yet, so Compliance
  // filters this by `deviceId` client-side rather than waiting on a dedicated
  // backend projection. Packages, Snapshots and Activity each have a real
  // per-device endpoint of their own.
  // Compliance evidence and the audit log are admin-only, so a member's own device page
  // does not ask for them.
  const checksQuery = useComplianceChecks(isAdmin);
  // Only a cloud device has snapshots. Waits for the device, so a Mac never asks.
  const snapshotsQuery = useDeviceSnapshots(deviceId, deviceQuery.data?.kind === "cloud");
  const { inspect, isPending: inspectPending } = useInspectSnapshot();
  // Legal hold moved here from the Archive page, which could only ever reach the one
  // snapshot archiving took. Retention applies to every snapshot, so the control belongs
  // where every snapshot is listed.
  const [legalHoldTarget, setLegalHoldTarget] = useState<ArchivedSnapshot | null>(null);

  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [resizeOpen, setResizeOpen] = useState(false);
  // Any person in the org may read a profile, so a member sees which one their device is on.
  const profileQuery = useProfile(deviceQuery.data?.profileId);
  const [restartOpen, setRestartOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [reportLostOpen, setReportLostOpen] = useState(false);
  const [markFoundOpen, setMarkFoundOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<DetailTab>("properties");
  // Lives here, not inside the tab, because its two halves render on either side
  // of the Tabs boundary. `enabled` keeps the fetch lazy: the toolbar is mounted
  // by this page rather than by TabsContent, so Radix unmounting an inactive tab
  // no longer holds the query back on its own.
  const activity = useDeviceActivityState(
    deviceId,
    peopleQuery.data,
    isAdmin && activeTab === "activity",
  );

  if (deviceQuery.isPending) {
    return <PageLoader label="Loading device" />;
  }
  if (deviceQuery.isError || !deviceQuery.data) {
    return <p className="text-sm text-destructive">Device not found.</p>;
  }

  const device = deviceQuery.data;
  const isMac = device.kind === "physical";
  const tabs = visibleDetailTabs(device.kind, isAdmin);
  // Owner is required at creation — a device has exactly one owner, always a
  // person — but never shown again after that — not `activePeople`-filtered like the create
  // dialog's picker, since a device's *existing* owner isn't re-validated as still active here.
  const owner = peopleQuery.data?.find((person) => person.id === device?.ownerPersonId);
  const stopped = device.state === "stopped";
  const transition = device.powerTransition;
  // Why a live action is not available now, in words. Null when it is.
  const notLive =
    transition === "stopping"
      ? "The device is stopping."
      : stopped
        ? "The device is stopped. Start it first."
        : device.state !== "running"
          ? "Only a running device has a live tunnel daemon connection to attach to."
          : null;

  // The snapshot `archiveDevice()` took when this device was archived — the header's
  // Restore action mirrors the header's Archive action, same as the Snapshots tab's own
  // per-row restore (which also covers any earlier upgrade/manual snapshot).
  const latestArchiveSnapshot = snapshotsQuery.data
    ?.filter((s) => s.trigger === "archive")
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Link to="/devices" className="hover:text-foreground hover:underline">
          Devices
        </Link>
        <span aria-hidden="true">/</span>
        <span className="text-foreground">{device.name}</span>
      </div>
      <div className="flex items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
          {isMac ? (
            <Laptop className="size-4" aria-hidden="true" />
          ) : (
            <OsIcon image={device.cloud?.image ?? ""} className="size-4" />
          )}
        </span>
        <h1 className="text-xl font-semibold">{device.name}</h1>
        <Badge variant="outline">{DEVICE_KIND_LABEL[device.kind]}</Badge>
        <Badge
          variant={transition ? "secondary" : DEVICE_STATE_BADGE_VARIANT[device.state]}
          dot={stopped || transition !== null}
        >
          {transition === "stopping"
            ? "Stopping…"
            : transition === "starting"
              ? "Starting…"
              : deviceStateLabel(device.state, device.kind)}
        </Badge>
        {isLost(device) && <Badge variant="destructive">Lost</Badge>}
        <div className="ml-auto flex items-center gap-2">
          {can("connect") && (
            <Button
              variant="outline"
              size="sm"
              disabled={notLive !== null}
              title={notLive ?? undefined}
              onClick={() => setFilesOpen(true)}
            >
              Files
            </Button>
          )}
          {can("connect") && (
            <Button
              variant="outline"
              size="sm"
              disabled={notLive !== null}
              title={notLive ?? undefined}
              onClick={() => setConnectOpen(true)}
            >
              Connect
            </Button>
          )}
          {/* Stop and Start: the owner or an admin, no approval. Only one shows at a time. */}
          {can("power") && stopped && (
            <Button
              variant="outline"
              size="sm"
              disabled={transition !== null || startMutation.isPending}
              title={transition === "starting" ? "The device is starting." : undefined}
              onClick={() => startMutation.mutate()}
            >
              {transition === "starting" || startMutation.isPending ? "Starting…" : "Start"}
            </Button>
          )}
          {can("power") && !stopped && (
            <Button
              variant="outline"
              size="sm"
              disabled={device.state !== "running" || transition !== null}
              title={
                transition === "stopping"
                  ? "The device is stopping."
                  : device.state !== "running"
                    ? "Only a running device can be stopped."
                    : "Stop the device to save money. Nothing on it is lost."
              }
              onClick={() => setStopOpen(true)}
            >
              {transition === "stopping" ? "Stopping…" : "Stop"}
            </Button>
          )}
          {can("restart") && (
            <Button
              variant="outline"
              size="sm"
              disabled={device.state !== "running" || transition !== null}
              title={
                stopped
                  ? "The device is stopped. Start it instead."
                  : transition === "stopping"
                    ? "The device is stopping."
                    : device.state !== "running"
                      ? "Only a running device can be restarted."
                      : undefined
              }
              onClick={() => setRestartOpen(true)}
            >
              Restart
            </Button>
          )}
          {can("resize") && device.cloud && (
            <Button
              variant="outline"
              size="sm"
              disabled={ARCHIVED_DEVICE_STATES.has(device.state)}
              onClick={() => setResizeOpen(true)}
            >
              Resize
            </Button>
          )}
          {can("upgrade") && (
            <Button
              variant="outline"
              size="sm"
              disabled={stopped}
              title={stopped ? "The device is stopped. Start it first." : undefined}
              onClick={() => setUpgradeOpen(true)}
            >
              Upgrade
            </Button>
          )}
          {/* Report lost and Mark found: a Mac only, the owner or an admin. */}
          {subject && canReportLost(subject, device) && (
            <Button variant="outline" size="sm" onClick={() => setReportLostOpen(true)}>
              Report lost
            </Button>
          )}
          {subject && canMarkFound(subject, device) && (
            <Button variant="outline" size="sm" onClick={() => setMarkFoundOpen(true)}>
              Mark found
            </Button>
          )}
          {can("archive") && (
            <Button
              variant="outline"
              size="sm"
              disabled={ARCHIVED_DEVICE_STATES.has(device.state)}
              title={ARCHIVED_DEVICE_STATES.has(device.state) ? "Already archived." : undefined}
              onClick={() => setArchiveOpen(true)}
            >
              Archive
            </Button>
          )}
          {/* Restore takes the owner or an admin, and always an approval. */}
          {can("snapshot") &&
            ARCHIVED_DEVICE_STATES.has(device.state) &&
            (latestArchiveSnapshot?.subState === "restorable" ? (
              <RestoreDialog snapshot={latestArchiveSnapshot} />
            ) : (
              <Button
                size="sm"
                disabled
                // The server's own reason, not one re-derived here. This used to read
                // `expiredAt` alone, which meant a snapshot that captured nothing — or
                // one whose disks have since vanished from the provider — showed a live
                // Restore button over data that is not there.
                title={
                  latestArchiveSnapshot?.restoreUnavailableReason ??
                  "No archive snapshot on record."
                }
              >
                Restore
              </Button>
            ))}
        </div>
      </div>
      {device.state === "error" && device.cloud?.lastError && (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {device.cloud?.lastError}
        </div>
      )}
      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as DetailTab)}>
        {/* The tab row doubles as the active tab's toolbar. Activity's search and
            filters sit opposite the pills rather than above its table: they act on
            what the tab below shows, and a second full-width bar between the tabs
            and the table pushed the data itself further down the page. Only the
            active tab may fill this slot, and only Activity does today. */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList>
            {tabs.map((tab) => (
              <TabsTrigger key={tab} value={tab}>
                {TAB_LABEL[tab]}
              </TabsTrigger>
            ))}
          </TabsList>
          {activeTab === "activity" && <DeviceActivityToolbar state={activity} />}
        </div>

        <TabsContent value="properties" className="flex flex-col gap-4">
          <Card>
            <CardContent className="pt-4">
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
                {/* Every device has exactly one owner, always a person, never omitted or
                    shared — required at creation (add-device-dialog.tsx) but, until now,
                    never surfaced again anywhere in the Devices UI. First in the list: who's
                    accountable outranks the infrastructure specifics beside it. */}
                <PropertyRow
                  icon={User}
                  label="Owner"
                  value={
                    peopleQuery.isPending ? (
                      <span className="text-xs text-muted-foreground">loading…</span>
                    ) : (
                      (owner?.email ?? device.ownerPersonId ?? "—")
                    )
                  }
                />
                {isMac && <MacIdentityRows device={device} people={peopleQuery.data} />}
                {!isMac && (
                  <PropertyRow
                    icon={Layers}
                    label="Profile"
                    value={
                      <span className="flex items-center gap-2">
                        {device.profileId ? (
                          isAdmin ? (
                            <Link
                              to="/profiles/$profileId"
                              params={{ profileId: device.profileId }}
                              className="text-primary hover:underline"
                            >
                              {profileQuery.data?.name ?? "…"}
                            </Link>
                          ) : (
                            (profileQuery.data?.name ?? "…")
                          )
                        ) : (
                          <span className="text-muted-foreground">None</span>
                        )}
                        {profileQuery.data?.baseProfileName && (
                          <span className="text-xs text-muted-foreground">
                            extends {profileQuery.data.baseProfileName}
                          </span>
                        )}
                        {isAdmin && !ARCHIVED_DEVICE_STATES.has(device.state) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-xs"
                            onClick={() => setProfileOpen(true)}
                          >
                            Change
                          </Button>
                        )}
                      </span>
                    }
                  />
                )}
                {device.cloud && (
                  <>
                    <PropertyRow icon={Cloud} label="Provider" value={device.cloud.provider} />
                    {device.cloud.region && (
                      <PropertyRow icon={MapPin} label="Region" value={device.cloud.region} />
                    )}
                    <PropertyRow icon={Cpu} label="Size" value={device.cloud.sizeSku} />
                    <PropertyRow
                      icon={Disc}
                      label="Image"
                      value={
                        <span className="flex items-center gap-1.5">
                          <OsIcon image={device.cloud.image} className="size-3.5 shrink-0" />
                          {device.cloud.image}
                        </span>
                      }
                    />
                  </>
                )}
                {!isMac && (
                  <PropertyRow
                    icon={Clock}
                    label="Last verified"
                    value={<LastVerified device={device} />}
                  />
                )}
              </dl>
            </CardContent>
          </Card>
          {device.posture && <DevicePostureCard posture={device.posture} />}
          {can("restart") && device.cloud && (
            <DeviceComputeCard deviceId={device.id} sizeSku={device.cloud.sizeSku} />
          )}
          {/* An Azure device proves who it is with its managed identity. Every other device
              enrolls with a single-use token. */}
          {can("enroll") && device.cloud?.provider !== "azure" && (
            <DeviceEnrollmentCard
              deviceId={device.id}
              archived={ARCHIVED_DEVICE_STATES.has(device.state)}
              lost={isLost(device)}
            />
          )}
        </TabsContent>

        {tabs.includes("manifest") && (
          <TabsContent value="manifest">
            <DeviceManifestTab
              deviceId={deviceId}
              profileId={device.profileId}
              canEditManifest={can("editManifest")}
              // On a Mac only Homebrew (brew:) rows get install and remove: the table offers
              // them for installable kinds, and mac: apps are not one.
              canRequestActions={can("packages")}
              isMac={isMac}
              appCopies={device.posture?.reported?.appCopies ?? null}
            />
          </TabsContent>
        )}

        <TabsContent value="compliance">
          <Card>
            <CardContent className="flex flex-col gap-3 pt-4">
              {checksQuery.isPending &&
                COMPLIANCE_SKELETON_KEYS.map((key) => (
                  <div
                    key={key}
                    className="flex flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0"
                  >
                    <Skeleton className="h-5 w-44 rounded-full" />
                  </div>
                ))}
              {checksQuery.isError && (
                <p className="text-sm text-destructive">Failed to load compliance checks.</p>
              )}
              {checksQuery.data?.map((check) => {
                const deviceFindings = check.findings.filter(
                  (finding) => finding.deviceId === deviceId,
                );
                return (
                  <div
                    key={check.id}
                    className="flex flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <ControlStatus status={check.status} label={check.label} />
                    </div>
                    {deviceFindings.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        No open findings for this device.
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-1.5 rounded-md bg-muted/50 p-2.5">
                        {deviceFindings.map((finding) => (
                          <li
                            key={finding.id}
                            className="flex items-center justify-between gap-3 text-xs"
                          >
                            {/* `summary` is built for the org-wide Evidence export view,
                                    where a finding needs its device id spelled out — here
                                    every finding is already this one device's, so that
                                    repeated prefix is dropped. */}
                            <span className="text-foreground">
                              {finding.summary.replace(`${finding.deviceId}: `, "")}
                            </span>
                            <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-muted-foreground">
                              <Badge variant={SEVERITY_VARIANT[finding.severity]}>
                                {finding.severity}
                              </Badge>
                              open {daysOpen(finding.openSince)}d
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </TabsContent>

        {tabs.includes("snapshots") && (
          <TabsContent value="snapshots">
            <Card>
              <CardContent className="p-0">
                {snapshotsQuery.isPending ||
                snapshotsQuery.isError ||
                (snapshotsQuery.data?.length ?? 0) > 0 ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Trigger</TableHead>
                        <TableHead>
                          <span className="flex items-center gap-1.5">
                            <TableHeaderIcon icon={Clock} />
                            Created
                          </span>
                        </TableHead>
                        <TableHead>Retention</TableHead>
                        <TableHead>Size</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {snapshotsQuery.isPending &&
                        Array.from({ length: 2 }, (_, i) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-count skeleton placeholder rows, never reordered.
                          <TableRow key={i}>
                            <TableCell colSpan={5}>
                              <Skeleton className="h-4 w-full" />
                            </TableCell>
                          </TableRow>
                        ))}
                      {snapshotsQuery.isError && (
                        <TableRow>
                          <TableCell colSpan={5} className="text-center text-destructive">
                            Failed to load snapshots.
                          </TableCell>
                        </TableRow>
                      )}
                      {snapshotsQuery.data?.map((snapshot) => (
                        <TableRow key={snapshot.id}>
                          <TableCell>
                            <Badge variant="outline">
                              {SNAPSHOT_TRIGGER_LABEL[snapshot.trigger]}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {formatDate(snapshot.createdAt)}
                          </TableCell>
                          <TableCell>
                            <RetentionStatus snapshot={snapshot} />
                          </TableCell>
                          <TableCell className="text-sm text-muted-foreground">
                            {formatSnapshotSize(snapshot)}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-2">
                              {/* This tab is the only place manual and upgrade snapshots
                                are listed — the Archive page shows one archive-trigger
                                snapshot per archived device — so without this button a
                                snapshot someone took on purpose could not be opened from
                                the console at all. Greyed WITH the reason rather than
                                hidden, the rule `sub-state.ts` states. */}
                              {can("connect") && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={snapshot.subState !== "restorable" || inspectPending}
                                  title={snapshot.restoreUnavailableReason ?? undefined}
                                  onClick={() => inspect(snapshot.id)}
                                >
                                  <FolderSearch />
                                  Browse files
                                </Button>
                              )}
                              {/* Icon-only to keep three controls in one cell; the label is
                                on aria-label, and RetentionStatus already renders "Legal
                                hold" in the Retention column when one is on, so the state
                                is readable without opening anything. */}
                              {isAdmin && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  aria-label={
                                    snapshot.legalHold ? "Clear legal hold" : "Place legal hold"
                                  }
                                  onClick={() => setLegalHoldTarget(snapshot)}
                                >
                                  {snapshot.legalHold ? <LockOpen /> : <Lock />}
                                </Button>
                              )}
                              {snapshot.subState !== "restorable" ? (
                                <span
                                  className="text-xs text-muted-foreground"
                                  title={snapshot.restoreUnavailableReason ?? undefined}
                                >
                                  {SNAPSHOT_UNAVAILABLE_LABEL[snapshot.subState]}
                                </span>
                              ) : can("snapshot") ? (
                                <RestoreDialog snapshot={snapshot} />
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : (
                  <EmptyState
                    icon={History}
                    title="No snapshots yet"
                    description="Archiving, upgrading, or manually snapshotting this device will list them here."
                  />
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}

        {tabs.includes("vulnerabilities") && (
          <TabsContent value="vulnerabilities">
            <DeviceVulnerabilitiesTab
              deviceId={deviceId}
              device={{
                canScan: can("scan"),
                kind: device.kind,
                state: device.state,
                powerTransition: transition,
              }}
            />
          </TabsContent>
        )}

        {tabs.includes("sessions") && (
          <TabsContent value="sessions">
            <DeviceSessionsTab deviceId={deviceId} />
          </TabsContent>
        )}

        <TabsContent value="activity">
          <DeviceActivityPanel state={activity} />
        </TabsContent>
      </Tabs>
      {can("upgrade") && (
        <UpgradeDeviceDialog device={device} open={upgradeOpen} onOpenChange={setUpgradeOpen} />
      )}
      {can("connect") && (
        <>
          <ConnectTerminalDialog device={device} open={connectOpen} onOpenChange={setConnectOpen} />
          <BrowseFilesDialog device={device} open={filesOpen} onOpenChange={setFilesOpen} />
        </>
      )}
      {can("restart") && (
        <RestartDeviceDialog device={device} open={restartOpen} onOpenChange={setRestartOpen} />
      )}
      {isMac && subject && (
        <>
          <ReportLostDialog
            device={device}
            isOwner={device.ownerPersonId === subject.personId}
            open={reportLostOpen}
            onOpenChange={setReportLostOpen}
          />
          <MarkFoundDialog device={device} open={markFoundOpen} onOpenChange={setMarkFoundOpen} />
        </>
      )}
      {can("power") && (
        <StopDeviceDialog device={device} open={stopOpen} onOpenChange={setStopOpen} />
      )}
      <ArchiveDeviceDialog device={device} open={archiveOpen} onOpenChange={setArchiveOpen} />
      {can("resize") && device.cloud && (
        <ResizeDeviceDialog
          open={resizeOpen}
          onOpenChange={setResizeOpen}
          device={{ id: device.id, sizeSku: device.cloud.sizeSku, image: device.cloud.image }}
        />
      )}
      {!isMac && (
        <DeviceProfileDialog
          open={profileOpen}
          onOpenChange={setProfileOpen}
          deviceId={device.id}
          currentProfileId={device.profileId}
        />
      )}
      <LegalHoldDialog
        snapshot={legalHoldTarget}
        onOpenChange={(open) => {
          if (!open) setLegalHoldTarget(null);
        }}
      />
    </div>
  );
}
