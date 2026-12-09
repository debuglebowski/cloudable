import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Activity,
  Archive,
  Clock,
  Laptop,
  Plus,
  Server,
  ShieldCheck,
  Type,
  User,
} from "lucide-react";
import { useState } from "react";

import { devicesKeys, isDeviceStale, listDevices } from "@/api/devices";
import { listPeople as listPeopleDirectory } from "@/api/people-directory";
import { Freshness } from "@/components/freshness";
import { OsIcon } from "@/components/os-icon";
import { PersonAvatar } from "@/components/person-avatar";
import { TableHeaderIcon } from "@/components/table-header-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { useIsAdmin } from "@/lib/role";

import { AddDeviceDialog } from "./add-device-dialog";
import { AddMacDialog } from "./add-mac-dialog";
import { DEVICE_KIND_LABEL, deviceStateLabel, isLost } from "./device-kind";
import { PostureBadge } from "./device-posture-card";
import { ARCHIVED_DEVICE_STATES, DEVICE_STATE_BADGE_VARIANT } from "./device-state";

export function DevicesPage() {
  const [showArchived, setShowArchived] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addMacOpen, setAddMacOpen] = useState(false);
  // Members do not create cloud devices; an admin creates one for each person. Anyone signed in
  // may add a Mac: a member their own, an admin anyone's.
  const isAdmin = useIsAdmin();

  const { data, isPending, isError, error } = useQuery({
    queryKey: devicesKeys.list(),
    queryFn: listDevices,
  });
  // Same query key `device-detail-page.tsx`/`add-device-dialog.tsx` already use for this
  // exact directory lookup — one shared cache entry, not a third independent fetch.
  const peopleQuery = useQuery({
    queryKey: ["people-directory"],
    queryFn: listPeopleDirectory,
  });

  const devices = (data ?? []).filter(
    (device) => showArchived || !ARCHIVED_DEVICE_STATES.has(device.state),
  );

  function ownerEmail(ownerPersonId: string | null): string {
    if (!ownerPersonId) return "—";
    return peopleQuery.data?.find((person) => person.id === ownerPersonId)?.email ?? ownerPersonId;
  }

  return (
    // h-full min-h-0: bounds this page to `main`'s real available height
    // instead of an arbitrary vh fraction, giving the table wrapper below a
    // real ceiling to shrink against.
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex shrink-0 items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Devices</h1>
          <p className="text-sm text-muted-foreground">
            Cloud devices and Macs this org governs. Archived devices stay here behind a filter.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setShowArchived((value) => !value)}>
            <Archive />
            {showArchived ? "Hide archived" : "Show archived"}
          </Button>
          <Button
            variant={isAdmin ? "outline" : "default"}
            size="sm"
            onClick={() => setAddMacOpen(true)}
          >
            <Laptop />
            Add a Mac
          </Button>
          {isAdmin && (
            <Button size="sm" onClick={() => setAddOpen(true)}>
              <Plus />
              Add device
            </Button>
          )}
        </div>
      </div>

      {isError && (
        <p className="text-sm text-destructive">
          Failed to load devices{error instanceof Error ? `: ${error.message}` : ""}.
        </p>
      )}

      {!isError && (
        // Shadow, not a bare table on the page background — same elevation as
        // every other list page's table wrapper (People, Access, Archive,
        // Audit), per Card's own comment for the exact value and why there's
        // no border alongside it. min-h-0, no flex-1: this shrinks (flex's
        // default flex-shrink: 1) to whatever's actually left under the
        // header when content overflows, but never grows past its own
        // content — a short table just collapses instead of stretching into
        // empty space. `containerClassName` swaps Table's own flat
        // max-h-[60vh] cap for a real h-full fill of this bounded box, so the
        // cap tracks the page's real layout instead of a fixed vh fraction.
        <div className="min-h-0 overflow-hidden rounded-2xl border border-muted-foreground/20 bg-card shadow-[0_4px_12px_0_rgba(0,0,0,0.08)]">
          {isPending || devices.length > 0 ? (
            <Table containerClassName="h-full max-h-none">
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <span className="flex items-center gap-1.5">
                      <TableHeaderIcon icon={Type} />
                      Name
                    </span>
                  </TableHead>
                  {/* Right after Name — same ordering as the detail page's own rail
                    (Owner listed first there too, see its comment): who's accountable
                    for a device outranks its state. */}
                  <TableHead>
                    <span className="flex items-center gap-1.5">
                      <TableHeaderIcon icon={User} />
                      Owner
                    </span>
                  </TableHead>
                  <TableHead>
                    <span className="flex items-center gap-1.5">
                      <TableHeaderIcon icon={Activity} />
                      State
                    </span>
                  </TableHead>
                  <TableHead>
                    <span className="flex items-center gap-1.5">
                      <TableHeaderIcon icon={ShieldCheck} />
                      Posture
                    </span>
                  </TableHead>
                  <TableHead>
                    <span className="flex items-center gap-1.5">
                      <TableHeaderIcon icon={Clock} />
                      Last verified
                    </span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isPending &&
                  Array.from({ length: 5 }, (_, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed-count skeleton placeholder rows, never reordered.
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className="h-4 w-24" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-32" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-5 w-16 rounded-md" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-5 w-14 rounded-md" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="h-4 w-14" />
                      </TableCell>
                    </TableRow>
                  ))}
                {devices.map((device) => (
                  <TableRow key={device.id}>
                    <TableCell>
                      {/* A leading identity glyph before the primary column — same
                      convention as People's PersonAvatar-led Email column, and
                      the reference product's own row-leading company/contact
                      avatar (companies.png/records.png). */}
                      <div className="flex items-center gap-2">
                        <Link
                          to="/devices/$deviceId"
                          params={{ deviceId: device.id }}
                          className="flex items-center gap-1.5 whitespace-nowrap font-medium text-primary hover:underline"
                        >
                          {device.kind === "physical" ? (
                            <Laptop className="size-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <OsIcon
                              image={device.cloud?.image ?? ""}
                              className="size-3.5 shrink-0"
                            />
                          )}
                          {device.name}
                        </Link>
                        <Badge variant="outline">{DEVICE_KIND_LABEL[device.kind]}</Badge>
                        {isLost(device) && <Badge variant="destructive">Lost</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>
                      {peopleQuery.isPending ? (
                        <Skeleton className="h-4 w-32" />
                      ) : (
                        <div className="flex items-center gap-2">
                          <PersonAvatar name={ownerEmail(device.ownerPersonId)} />
                          {/* Capped so a long email truncates instead of squeezing the columns
                              after it into wrapped badges. */}
                          <span
                            className="max-w-64 truncate"
                            title={ownerEmail(device.ownerPersonId)}
                          >
                            {ownerEmail(device.ownerPersonId)}
                          </span>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={DEVICE_STATE_BADGE_VARIANT[device.state]}
                        dot={device.state === "stopped"}
                        className="whitespace-nowrap"
                        title={
                          device.state === "error" && device.cloud?.lastError
                            ? device.cloud?.lastError
                            : undefined
                        }
                      >
                        {deviceStateLabel(device.state, device.kind)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <PostureBadge posture={device.posture} />
                    </TableCell>
                    <TableCell>
                      {device.lastVerifiedAt ? (
                        <span className="inline-flex items-center gap-1.5">
                          {/* Device model only has one timestamp (`lastVerifiedAt`); Freshness
                           * wants an occurred/recorded pair to flag late reporting, so both are
                           * set to the same value here — a deliberate simplification, not real data. */}
                          <Freshness
                            occurredAt={device.lastVerifiedAt}
                            recordedAt={device.lastVerifiedAt}
                          />
                          {isDeviceStale(device.lastVerifiedAt, device.kind) && (
                            <Badge variant="stale">Not reporting</Badge>
                          )}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {device.kind === "physical" ? "no check-in yet" : "not yet verified"}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              icon={Server}
              title="No devices yet"
              description={
                isAdmin
                  ? "Add a device or a Mac to bring it under management."
                  : "You don't have a device yet. Add your Mac, or ask an admin for a cloud device."
              }
            />
          )}
        </div>
      )}
      {isAdmin && <AddDeviceDialog open={addOpen} onOpenChange={setAddOpen} />}
      <AddMacDialog open={addMacOpen} onOpenChange={setAddMacOpen} />
    </div>
  );
}
