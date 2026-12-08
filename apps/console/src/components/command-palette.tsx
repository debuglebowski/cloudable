import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { devicesKeys, listDevices } from "@/api/devices";
import { listPeople, peopleKeys } from "@/api/people";
import { OsIcon } from "@/components/os-icon";
import { PersonAvatar } from "@/components/person-avatar";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { canSeePage, useRoleSubject } from "@/lib/role";
import { NAV_ITEMS } from "@/nav-config";

import { deviceStateLabel } from "@/routes/devices/device-kind";
import { ARCHIVED_DEVICE_STATES } from "@/routes/devices/device-state";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Global Cmd/Ctrl+K palette: jump to any nav page, search devices by name and go
 * straight to a device's detail page, or search people by email (lands on /people —
 * see the People group's own comment below for why). Controlled from `RootLayout`
 * (root.tsx) so both the keyboard shortcut and the visible sidebar search button open
 * the same instance.
 */
export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  const subject = useRoleSubject();

  const { data: devices } = useQuery({
    queryKey: devicesKeys.list(),
    queryFn: listDevices,
    enabled: open,
  });
  // The roster is admin-only; a member's list holds only themselves.
  const { data: people } = useQuery({
    queryKey: peopleKeys.list(),
    queryFn: listPeople,
    enabled: open && subject !== undefined && canSeePage(subject, "admin"),
  });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        onOpenChange(!open);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  // NAV_ITEMS.to is a plain string, not a statically-known route literal (same
  // reason root.tsx renders nav links as plain <a> tags instead of typed <Link>),
  // so this goes through the router's imperative navigate rather than fighting
  // the typed `to` union for a runtime value.
  function goTo(path: string) {
    onOpenChange(false);
    navigate({ to: path });
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="Search devices, people, or jump to a page…" />
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        <CommandGroup heading="Go to">
          {NAV_ITEMS.filter(
            (item) =>
              item.access === undefined ||
              (subject !== undefined && canSeePage(subject, item.access)),
          ).map((item) => {
            const Icon = item.icon;
            return (
              <CommandItem key={item.to} value={item.label} onSelect={() => goTo(item.to)}>
                {/* Same fixed identity color as the sidebar (see nav-config.ts) —
                    Devices/People stay recognizable here too, not flattened to
                    the item's default icon color. */}
                <Icon className={item.iconColorClassName} />
                {item.label}
              </CommandItem>
            );
          })}
        </CommandGroup>
        {devices && devices.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Devices">
              {devices
                .filter((device) => !ARCHIVED_DEVICE_STATES.has(device.state))
                .map((device) => (
                  <CommandItem
                    key={device.id}
                    value={device.name}
                    onSelect={() => goTo(`/devices/${device.id}`)}
                  >
                    {/* Same leading identity icon as the Devices table's own Name
                        column (and this group's People sibling, via PersonAvatar) —
                        a device result shouldn't be the one place in this list
                        that lost its icon. */}
                    <OsIcon image={device.cloud?.image ?? ""} className="size-4 shrink-0" />
                    <span>{device.name}</span>
                    <span className="ml-auto text-xs text-muted-foreground">
                      {deviceStateLabel(device.state, device.kind)}
                    </span>
                  </CommandItem>
                ))}
            </CommandGroup>
          </>
        )}
        {people && people.length > 0 && (
          <>
            <CommandSeparator />
            {/* People has no per-person detail route (it's a flat, fully-editable table,
                not individually addressable pages) — every match lands on /people rather
                than a specific record, same as clicking "People" under Go to. Still useful:
                it's a fast "is there a person named X" check that jumps straight there. */}
            <CommandGroup heading="People">
              {people.map((person) => (
                <CommandItem key={person.id} value={person.email} onSelect={() => goTo("/people")}>
                  <PersonAvatar name={person.email} className="size-4" />
                  <span>{person.email}</span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {person.active ? "Active" : "Deactivated"}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
