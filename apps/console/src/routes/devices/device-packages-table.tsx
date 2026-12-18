import {
  type AppCopies,
  isInstallablePackageName,
  isMacBaselinePackage,
} from "@cloudable/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Box,
  Download,
  type LucideIcon,
  MoreHorizontal,
  Package,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";

import {
  type DevicePackageRow,
  ManifestOverrideError,
  PackageActionError,
  type PackageActionOp,
  type PackageSetting,
  createPackageAction,
  devicesKeys,
  getDevicePackages,
  updateDevicePackages,
} from "@/api/devices";
import { useOrgPackages } from "@/api/organisation";
import { useProfile } from "@/api/profiles";
import { PackageEntryDialog, type PackageEntryDialogMode } from "@/components/package-entry-dialog";
import { TableHeaderIcon } from "@/components/table-header-icon";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { refusalReason } from "@/lib/api-client";
import {
  PACKAGE_SETTINGS,
  PACKAGE_SETTING_LABELS,
  describeSettingChange,
  formatNextTry,
  settingUnavailableReason,
} from "@/lib/package-setting";

/**
 * A device's packages: what it is allowed to have, what it actually has, and
 * the buttons that change either.
 *
 * Permission and installation are separate columns because they are separate
 * facts. A package can be allowed and absent because nobody has installed it
 * yet, or present and disallowed because somebody installed it anyway — which
 * is exactly the case the compliance check exists to catch. Collapsing them
 * into one "status" would hide the interesting half.
 *
 * One Permission column says both whether a package may be here and what
 * Cloudable does about it: Excluded, Allowed, Ensure installed (installed when
 * missing) or Ensure latest version (also kept updated). A dash means nobody
 * declared it, and a line under it says where the entry comes from. Moving to an
 * ensure value waits for an approval.
 *
 * Everything else a person can do to a row is in its menu: install, uninstall,
 * edit (or override, for an org entry), and remove this device's own entry,
 * which for an override means going back to the org's entry.
 *
 * Base image packages are hidden behind the toggle. A real Ubuntu server image
 * is several hundred packages, and listing them by default buries the handful
 * anyone came here to look at.
 */
export function DevicePackagesTable({
  deviceId,
  profileId,
  canEditPermission,
  canRequestActions,
  isMac = false,
  appCopies = null,
}: {
  deviceId: string;
  profileId: string | null;
  /** Which packages a device may have is configuration: admin only. */
  canEditPermission: boolean;
  /** Installing and removing: the owner or an admin. */
  canRequestActions: boolean;
  /** A Mac has no image: its background rows are Apple's apps and Homebrew dependencies. */
  isMac?: boolean;
  /** A Mac's apps found at more than one path. A `mac:` row with copies says how many. */
  appCopies?: readonly AppCopies[] | null;
}) {
  const copiesByName = new Map(
    (appCopies ?? []).map((app) => [`mac:${app.bundleId}`, app.copies.length]),
  );
  const queryClient = useQueryClient();
  const [showBaseline, setShowBaseline] = useState(false);
  const [entryDialog, setEntryDialog] = useState<PackageEntryDialogMode | null>(null);
  const [removing, setRemoving] = useState<DevicePackageRow | null>(null);

  // Which packages the org and the device's profile declare, so a device entry can say
  // whether it overrides one, and so its menu offers "reset" rather than "remove". Admin
  // only, like editing.
  const orgPackagesQuery = useOrgPackages({ enabled: canEditPermission });
  const profileQuery = useProfile(profileId, { enabled: canEditPermission });
  const inheritedNames = new Set(
    [
      ...(orgPackagesQuery.data ?? []),
      ...(profileQuery.data?.packages ?? []),
      ...(profileQuery.data?.base?.packages ?? []),
    ].map((entry) => entry.packageName),
  );

  const packagesQuery = useQuery({
    queryKey: devicesKeys.packages(deviceId),
    queryFn: () => getDevicePackages(deviceId),
    // An action lands on the device a poll later, so the table is stale the
    // moment it is rendered. Refetching keeps a pending row moving without the
    // person reloading the page to find out what happened.
    refetchInterval: (query) =>
      query.state.data?.items.some((row) => row.pendingAction) ? 5_000 : false,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: devicesKeys.packages(deviceId) });
    void queryClient.invalidateQueries({ queryKey: devicesKeys.manifest(deviceId) });
    void queryClient.invalidateQueries({ queryKey: devicesKeys.manifestHistory(deviceId) });
  };

  const actionMutation = useMutation({
    mutationFn: (vars: { packageName: string; op: PackageActionOp }) =>
      createPackageAction(deviceId, vars.packageName, vars.op),
    onSuccess: (result, vars) => {
      invalidate();
      // An install usually waits for an approver. Nothing is queued until one says yes.
      if (!result.action && result.approval?.status === "pending") {
        toast.success(`Asked to install "${vars.packageName}"`, {
          description: "Waiting for approval. It installs once an approver says yes.",
        });
        return;
      }
      // Deliberately not "installed": the device has not done anything yet.
      toast.success(
        vars.op === "install"
          ? `Asked this device to install "${vars.packageName}"`
          : `Asked this device to remove "${vars.packageName}"`,
      );
    },
    onError: (err) => {
      toast.error("Couldn't request that", {
        description:
          err instanceof PackageActionError
            ? err.body.error.code === "ensured_package"
              ? "This package is set to Ensure, so Cloudable would put it back. Set it to Allowed first."
              : err.body.error.message
            : (refusalReason(err) ?? err.message),
      });
    },
  });

  const permissionMutation = useMutation({
    mutationFn: (vars: { row: DevicePackageRow; target: PermissionValue }) =>
      updateDevicePackages(deviceId, { upserts: [permissionEdit(vars.row, vars.target)] }),
    onSuccess: (result, vars) => {
      invalidate();
      const name = vars.row.packageName;
      if (vars.target === "excluded") {
        toast.success(`"${name}" is no longer allowed on this device`);
        return;
      }
      const outcome = describeSettingChange(name, vars.target, result.ensureApprovals);
      if (result.ensureApprovals.some((approval) => approval.status === "pending")) {
        void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      }
      const show = outcome.kind === "success" ? toast.success : toast.error;
      show(outcome.title, outcome.description ? { description: outcome.description } : undefined);
    },
    onError: (err) => {
      toast.error("Couldn't change that", {
        description:
          err instanceof ManifestOverrideError
            ? err.body.error.message
            : (refusalReason(err) ?? err.message),
      });
    },
  });

  // Deletes this device's own entry. Where the org declares the package, the device goes
  // back to the org's entry; otherwise the package is no longer declared here at all.
  const removeMutation = useMutation({
    mutationFn: (row: DevicePackageRow) =>
      updateDevicePackages(deviceId, { removals: [row.packageName] }),
    onSuccess: (_result, row) => {
      invalidate();
      setRemoving(null);
      toast.success(
        inheritedNames.has(row.packageName)
          ? `"${row.packageName}" uses the inherited entry again`
          : `"${row.packageName}" removed from this device's manifest`,
      );
    },
    onError: (err) => {
      toast.error("Couldn't remove that", {
        description:
          err instanceof ManifestOverrideError
            ? err.body.error.message
            : (refusalReason(err) ?? err.message),
      });
    },
  });

  const allRows = packagesQuery.data?.items ?? [];
  // Image packages and apt-pulled dependencies are hidden together by default:
  // neither is something a person chose, and both run to hundreds of rows.
  const isBackground = (row: DevicePackageRow) =>
    row.isBaseline || (row.installedAsDependency === true && row.permission === null);
  const rows = nestParts(showBaseline ? allRows : allRows.filter((row) => !isBackground(row)));
  const baselineCount = allRows.filter(isBackground).length;
  const neverReported = packagesQuery.data?.lastReportedAt === null;

  return (
    <div className="flex flex-col gap-3">
      {neverReported && !packagesQuery.isPending && (
        <p className="text-sm text-muted-foreground">
          This device hasn't reported yet, so what's installed is unknown rather than nothing.
        </p>
      )}

      {(canEditPermission || baselineCount > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {baselineCount > 0 ? (
            <div className="flex items-center gap-2">
              <Checkbox
                id={`show-baseline-${deviceId}`}
                checked={showBaseline}
                onCheckedChange={(checked) => setShowBaseline(checked === true)}
              />
              <Label htmlFor={`show-baseline-${deviceId}`} className="text-sm font-normal">
                {isMac
                  ? "Show Apple apps and dependencies"
                  : "Show image packages and dependencies"}{" "}
                ({baselineCount})
              </Label>
            </div>
          ) : (
            <div />
          )}
          {canEditPermission && (
            <Button size="sm" onClick={() => setEntryDialog({ kind: "add" })}>
              <Plus />
              Add package
            </Button>
          )}
        </div>
      )}

      {/* min-h-0 and no flex-1: shrinks when content overflows, collapses to
          content otherwise. Same wrapper the Access page's tables use. */}
      <div className="min-h-0 overflow-hidden rounded-2xl border border-muted-foreground/20 bg-card shadow-[0_4px_12px_0_rgba(0,0,0,0.08)]">
        <Table containerClassName="h-full max-h-[60vh]">
          <TableHeader>
            <TableRow>
              <Th icon={Package}>Package</Th>
              <Th icon={ShieldCheck}>Permission</Th>
              <Th icon={Box}>Status</Th>
              <TableHead className="w-12">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {packagesQuery.isPending && <SkeletonRows widths={["w-32", "w-40", "w-28", "w-6"]} />}
            {packagesQuery.isError && (
              <TableRow>
                <TableCell colSpan={4} className="text-sm text-destructive">
                  Failed to load packages.
                </TableCell>
              </TableRow>
            )}
            {!packagesQuery.isPending && rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-sm text-muted-foreground">
                  {baselineCount === 0
                    ? "No packages."
                    : isMac
                      ? "Nothing declared or installed beyond Apple's own apps."
                      : "Nothing declared or added beyond the image this device was built from."}
                </TableCell>
              </TableRow>
            )}
            {rows.map((row) => (
              <PackageRow
                key={row.packageName}
                row={row}
                busy={
                  (actionMutation.isPending &&
                    actionMutation.variables?.packageName === row.packageName) ||
                  (permissionMutation.isPending &&
                    permissionMutation.variables?.row.packageName === row.packageName) ||
                  (removeMutation.isPending &&
                    removeMutation.variables?.packageName === row.packageName)
                }
                lineage={lineageOf(row, inheritedNames, profileId)}
                copies={copiesByName.get(row.packageName) ?? 1}
                canEditPermission={canEditPermission}
                canRequestActions={canRequestActions}
                onAction={(op) => actionMutation.mutate({ packageName: row.packageName, op })}
                onPermission={(target) => permissionMutation.mutate({ row, target })}
                onEdit={() =>
                  setEntryDialog({
                    kind: "edit",
                    inherited: row.source !== "device",
                    values: {
                      packageName: row.packageName,
                      versionPin: row.versionPin,
                      partOf: row.partOf ?? null,
                      description: row.description ?? null,
                      setting: row.setting ?? "allowed",
                    },
                  })
                }
                onRemove={() =>
                  // Going back to the org's entry loses nothing, so it needs no confirmation.
                  inheritedNames.has(row.packageName)
                    ? removeMutation.mutate(row)
                    : setRemoving(row)
                }
              />
            ))}
          </TableBody>
        </Table>
      </div>

      <PackageEntryDialog
        scope="device"
        save={(entry) =>
          updateDevicePackages(deviceId, {
            // Saving an entry means it is allowed here. Excluding is the Permission select's job.
            upserts: [{ ...entry, excluded: false }],
          })
        }
        mode={entryDialog}
        onOpenChange={(open) => {
          if (!open) setEntryDialog(null);
        }}
        takenNames={
          new Set(allRows.filter((row) => row.source === "device").map((row) => row.packageName))
        }
        partOfOptions={allRows
          .filter((row) => row.permission === "allowed")
          .map((row) => row.packageName)}
        onSaved={invalidate}
      />

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove "{removing?.packageName}" from this device?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.installed === "installed"
                ? "It is no longer allowed here. It stays installed, and counts as undeclared software until someone uninstalls it."
                : "It is no longer allowed here."}
              {removing?.setting && removing.setting !== "allowed"
                ? " Cloudable stops ensuring it."
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={removeMutation.isPending}
              onClick={(event) => {
                // Stay open until the request settles; success closes it.
                event.preventDefault();
                if (removing) removeMutation.mutate(removing);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Th({ icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <TableHead>
      <span className="flex items-center gap-1.5">
        <TableHeaderIcon icon={icon} />
        {children}
      </span>
    </TableHead>
  );
}

function SkeletonRows({ rows = 3, widths }: { rows?: number; widths: string[] }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed-count skeleton rows, never reordered.
        <TableRow key={i}>
          {widths.map((width, j) => (
            <TableCell key={width} className={j === widths.length - 1 ? "text-right" : undefined}>
              <Skeleton className={`h-4 ${width}`} />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </>
  );
}

/** One column for both facts: not declared (null), excluded, or allowed with its setting. */
type PermissionValue = "excluded" | PackageSetting;

const PERMISSION_LABELS: Record<PermissionValue, string> = {
  excluded: "Excluded",
  ...PACKAGE_SETTING_LABELS,
};

const permissionOf = (row: DevicePackageRow): PermissionValue | null =>
  row.permission === "disallowed"
    ? "excluded"
    : row.permission === "allowed"
      ? (row.setting ?? "allowed")
      : null;

/**
 * The one manifest edit a Permission change makes. Excluding also resets the
 * setting, so lifting the exclusion later can never bring back an Ensure
 * setting without a fresh approval.
 */
function permissionEdit(row: DevicePackageRow, target: PermissionValue) {
  if (target === "excluded") {
    return { packageName: row.packageName, excluded: true, setting: "allowed" as const };
  }
  return {
    packageName: row.packageName,
    // Lifting an exclusion, or declaring an undeclared package, is part of the same edit.
    ...(row.permission !== "allowed" ? { excluded: false } : {}),
    // A first device row for an inherited entry would otherwise declare
    // "any version" and quietly drop the org's version.
    ...(target !== "allowed" || row.permission === "allowed" ? { setting: target } : {}),
    ...(row.source !== null && row.source !== "device" && row.versionPin
      ? { versionPin: row.versionPin }
      : {}),
  };
}

/** Where a row's permission comes from, said in words under the select. */
type Lineage = "org" | "base" | "profile" | "override" | "device" | null;

const lineageOf = (
  row: DevicePackageRow,
  inheritedNames: ReadonlySet<string>,
  profileId: string | null,
): Lineage =>
  row.source === null
    ? null
    : row.source === "profile"
      ? // A profile row from another profile than the device's is its profile's base.
        row.sourceProfileId && row.sourceProfileId !== profileId
        ? "base"
        : "profile"
      : row.source !== "device"
        ? "org"
        : inheritedNames.has(row.packageName)
          ? "override"
          : "device";

const LINEAGE_LABELS: Record<Exclude<Lineage, null>, string> = {
  org: "From the org",
  base: "From the base profile",
  profile: "From the profile",
  override: "Overrides the org or profile",
  device: "This device only",
};

function PermissionCell({
  row,
  busy,
  canEdit,
  lineage,
  onPermission,
}: {
  row: DevicePackageRow;
  busy: boolean;
  canEdit: boolean;
  lineage: Lineage;
  onPermission: (target: PermissionValue) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <PermissionControl row={row} busy={busy} canEdit={canEdit} onPermission={onPermission} />
      {lineage && <span className="text-xs text-muted-foreground">{LINEAGE_LABELS[lineage]}</span>}
    </div>
  );
}

function PermissionControl({
  row,
  busy,
  canEdit,
  onPermission,
}: {
  row: DevicePackageRow;
  busy: boolean;
  canEdit: boolean;
  onPermission: (target: PermissionValue) => void;
}) {
  if (row.isBaseline && row.permission === null) {
    return (
      <span className="text-sm text-muted-foreground">
        {isMacBaselinePackage(row.packageName) ? "Apple's own" : "from the image"}
      </span>
    );
  }
  if (row.installedAsDependency && row.permission === null) {
    return <span className="text-sm text-muted-foreground">dependency</span>;
  }
  const value = permissionOf(row);
  if (!canEdit) {
    if (value === "excluded") return <Badge variant="outline">Excluded</Badge>;
    // A dash for undeclared: nobody has said anything at all, which is not the same as excluded.
    return (
      <span
        className={
          value === null || value === "allowed" ? "text-sm text-muted-foreground" : "text-sm"
        }
      >
        {value === null ? "—" : PERMISSION_LABELS[value]}
      </span>
    );
  }
  return (
    <Select
      {...(value !== null ? { value } : {})}
      onValueChange={(next) => {
        if (next !== value) onPermission(next as PermissionValue);
      }}
      disabled={busy}
    >
      <SelectTrigger className="h-8 w-48 text-xs" aria-label="Permission">
        <SelectValue placeholder="Not declared" />
      </SelectTrigger>
      <SelectContent>
        {(["excluded", ...PACKAGE_SETTINGS] as const).map((option) => {
          const reason =
            option === value || option === "excluded"
              ? null
              : settingUnavailableReason(option, row);
          return (
            <SelectItem key={option} value={option} disabled={reason !== null}>
              {PERMISSION_LABELS[option]}
              {reason && <span className="ml-1.5 text-xs text-muted-foreground">({reason})</span>}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

/** Whether Cloudable queued this action for an ensure setting, rather than a person asking. */
const isEnsureTriggered = (row: DevicePackageRow): boolean =>
  row.pendingAction?.trigger === "ensure_installed" ||
  row.pendingAction?.trigger === "ensure_latest";

function StatusCell({ row }: { row: DevicePackageRow }) {
  const pending = row.pendingAction;
  if (pending && (pending.status === "pending" || pending.status === "running")) {
    if (isEnsureTriggered(row)) {
      // An install on a package that is already there is an update to a newer version.
      return (
        <span className="text-sm text-muted-foreground">
          {row.installed === "installed"
            ? `updating${row.availableVersion ? ` to ${row.availableVersion}` : ""} (Ensure)…`
            : "installing (Ensure)…"}
        </span>
      );
    }
    return (
      <span className="text-sm text-muted-foreground">
        {pending.op === "install" ? "installing…" : "removing…"}
      </span>
    );
  }
  if (row.ensureFailure) {
    return (
      <div className="flex flex-col gap-0.5 text-sm">
        <span className="flex items-center gap-1.5">
          <Badge variant="destructive">install failed</Badge>
          <span className="text-muted-foreground">
            next try {formatNextTry(row.ensureFailure.nextAttemptAt)}
          </span>
        </span>
        <span
          className="max-w-md truncate font-mono text-xs text-muted-foreground"
          title={row.ensureFailure.reason}
        >
          {row.ensureFailure.reason}
        </span>
      </div>
    );
  }
  if (pending?.status === "expired") {
    return (
      <span className="flex items-center gap-1.5 text-sm">
        <Badge variant="outline">no reply</Badge>
        <span className="text-muted-foreground">the agent never reported back</span>
      </span>
    );
  }
  if (pending?.status === "failed") {
    return (
      <span className="flex items-center gap-1.5 text-sm">
        <Badge variant="destructive">failed</Badge>
        <span className="text-muted-foreground">{pending.failureReason}</span>
      </span>
    );
  }

  if (row.installed === "unknown") {
    // Not "not installed" — the device has told us nothing.
    return <span className="text-sm text-muted-foreground">unknown</span>;
  }
  if (row.installed === "not_installed") {
    return <span className="text-sm text-muted-foreground">not installed</span>;
  }
  return (
    <span className="flex items-center gap-1.5 text-sm">
      installed
      {row.installedVersion && (
        <span className="font-mono text-xs text-muted-foreground">{row.installedVersion}</span>
      )}
      {row.versionMismatch && (
        // Asking for a pin and getting something else is not a clean install,
        // so it does not get to look like one.
        <Badge variant="destructive" title={`Pinned to ${row.versionPin}`}>
          not the pinned version
        </Badge>
      )}
      {row.setting === "ensure_latest" &&
        row.availableVersion &&
        row.availableVersion !== row.installedVersion && (
          // Cloudable queues the update on the device's next check-in.
          <span className="text-xs text-muted-foreground">
            update to <span className="font-mono">{row.availableVersion}</span> available
          </span>
        )}
    </span>
  );
}

function PackageRow({
  row,
  busy,
  copies,
  lineage,
  canEditPermission,
  canRequestActions,
  onAction,
  onPermission,
  onEdit,
  onRemove,
}: {
  row: DevicePackageRow;
  busy: boolean;
  /** How many copies of this app the Mac has. 1 everywhere else. */
  copies: number;
  lineage: Lineage;
  canEditPermission: boolean;
  canRequestActions: boolean;
  onAction: (op: PackageActionOp) => void;
  onPermission: (target: PermissionValue) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <TableRow className={row.isBaseline ? "opacity-70" : undefined}>
      <TableCell className={row.partOf ? "pl-8 font-medium" : "font-medium"}>
        {row.partOf && <span className="mr-1 text-muted-foreground">↳</span>}
        {row.packageName}
        {row.versionPin && (
          <span className="ml-2 font-mono text-xs text-muted-foreground">
            pinned {row.versionPin}
          </span>
        )}
        {row.partOf && (
          <span className="block text-xs font-normal text-muted-foreground">
            part of {row.partOf}
          </span>
        )}
        {row.description && (
          <span className="block text-xs font-normal text-muted-foreground">{row.description}</span>
        )}
      </TableCell>
      <TableCell>
        <PermissionCell
          row={row}
          busy={busy}
          canEdit={canEditPermission}
          lineage={lineage}
          onPermission={onPermission}
        />
      </TableCell>
      <TableCell>
        <StatusCell row={row} />
        {copies > 1 && row.installed === "installed" && (
          <span className="block text-xs text-muted-foreground">{copies} copies</span>
        )}
      </TableCell>
      <TableCell className="text-right">
        <RowMenu
          row={row}
          busy={busy}
          lineage={lineage}
          canEditPermission={canEditPermission}
          canRequestActions={canRequestActions}
          onAction={onAction}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      </TableCell>
    </TableRow>
  );
}

/**
 * Everything a person can do to one row, in one place. Items that do not apply
 * are left out; an item that applies but is blocked right now is shown disabled
 * with the reason, so nobody has to guess why it is missing.
 */
function RowMenu({
  row,
  busy,
  lineage,
  canEditPermission,
  canRequestActions,
  onAction,
  onEdit,
  onRemove,
}: {
  row: DevicePackageRow;
  busy: boolean;
  lineage: Lineage;
  canEditPermission: boolean;
  canRequestActions: boolean;
  onAction: (op: PackageActionOp) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const outstanding =
    row.pendingAction?.status === "pending" || row.pendingAction?.status === "running";
  const isEnsured = row.setting === "ensure_installed" || row.setting === "ensure_latest";
  const known = row.installed !== "unknown";

  // Installing and uninstalling: never on a package the image shipped with,
  // and only for a kind Cloudable installs through: apt, npm, pipx, cargo or nix on a cloud
  // device, brew: on a Mac. Never home: or mac:. A device lists only the kinds that apply to it.
  const canAct =
    canRequestActions && !row.isBaseline && known && isInstallablePackageName(row.packageName);
  // An ensured package that is missing is installed by Cloudable anyway; only offer a
  // manual try when its last automatic one failed and the next is hours away.
  const showInstall =
    canAct && row.installed === "not_installed" && (!isEnsured || row.ensureFailure !== undefined);
  const showUninstall = canAct && row.installed === "installed";

  const showEdit = canEditPermission && row.permission === "allowed";
  // Only this device's own entry can be removed. An entry from the org is excluded instead.
  const showRemove = canEditPermission && row.source === "device";

  if (!showInstall && !showUninstall && !showEdit && !showRemove) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          disabled={busy}
          aria-label={`Actions for ${row.packageName}`}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {showInstall && (
          <DropdownMenuItem disabled={outstanding} onSelect={() => onAction("install")}>
            <Download />
            {row.ensureFailure ? "Try installing now" : "Install"}
          </DropdownMenuItem>
        )}
        {showUninstall && (
          <DropdownMenuItem
            disabled={outstanding || isEnsured}
            onSelect={() => onAction("uninstall")}
          >
            <Trash2 />
            {isEnsured ? "Uninstall (set to Allowed first)" : "Uninstall"}
          </DropdownMenuItem>
        )}
        {(showInstall || showUninstall) && (showEdit || showRemove) && <DropdownMenuSeparator />}
        {showEdit && (
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil />
            {lineage === "org" || lineage === "base" || lineage === "profile"
              ? "Override on this device…"
              : "Edit…"}
          </DropdownMenuItem>
        )}
        {showRemove &&
          (lineage === "override" ? (
            <DropdownMenuItem onSelect={onRemove}>
              <Undo2 />
              Reset to the inherited entry
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem destructive onSelect={onRemove}>
              <X />
              Remove from this device…
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Puts each declared part directly under its parent, keeping the server's
 * order otherwise. A part whose parent is not in the list stays where it was.
 */
export function nestParts(rows: ReadonlyArray<DevicePackageRow>): DevicePackageRow[] {
  const present = new Set(rows.map((row) => row.packageName));
  const partsByParent = new Map<string, DevicePackageRow[]>();
  for (const row of rows) {
    if (row.partOf && present.has(row.partOf)) {
      partsByParent.set(row.partOf, [...(partsByParent.get(row.partOf) ?? []), row]);
    }
  }
  const placed = new Set<string>();
  const out: DevicePackageRow[] = [];
  const place = (row: DevicePackageRow) => {
    if (placed.has(row.packageName)) return;
    placed.add(row.packageName);
    out.push(row);
    for (const part of partsByParent.get(row.packageName) ?? []) place(part);
  };
  for (const row of rows) {
    if (row.partOf && present.has(row.partOf)) continue;
    place(row);
  }
  // Anything left is in a cycle of parts; show it rather than lose it.
  for (const row of rows) place(row);
  return out;
}
