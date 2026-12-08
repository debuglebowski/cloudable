import { useMutation, useQueryClient } from "@tanstack/react-query";

import { archiveKeys } from "@/api/archive";
import { type Device, archiveDevice, devicesKeys } from "@/api/devices";
import { enrollmentKeys } from "@/api/enrollment";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorWords } from "@/lib/api-client";

export interface ArchiveDeviceDialogProps {
  device: Device;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Real `POST /api/v1/archive/devices/:id/archive` — one-way `live ->
 * archived_restorable` (archived, never deleted, so this never
 * offers anything stronger than "archive"). Not on the approval-consumer
 * list (`docs/lifecycle.md`), unlike Offboard's mutation — no reason/approval
 * step here, just a confirmation.
 *
 * A Mac (`physical`) archives too, owner only like a cloud device. Cloudable never held its data,
 * so there is no snapshot and no retention: its credentials and unused enroll tokens are revoked
 * and the record stays.
 */
export function ArchiveDeviceDialog({ device, open, onOpenChange }: ArchiveDeviceDialogProps) {
  const queryClient = useQueryClient();
  const isMac = device.kind === "physical";
  const mutation = useMutation({
    mutationFn: () => archiveDevice(device.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.detail(device.id) });
      void queryClient.invalidateQueries({ queryKey: devicesKeys.lists() });
      // A final snapshot is created as part of archiving — the Archive page's
      // snapshot list is now stale too.
      void queryClient.invalidateQueries({ queryKey: archiveKeys.snapshots() });
      // A Mac's credentials and unused enroll tokens are revoked with it.
      void queryClient.invalidateQueries({ queryKey: enrollmentKeys.device(device.id) });
    },
  });

  const result = mutation.data;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) mutation.reset();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Archive {device.name}?</DialogTitle>
          <DialogDescription>
            {isMac ? (
              <>
                Its access is revoked: the Mac's agent is cut off and unused enroll tokens are
                cancelled. Nothing on the Mac changes. The record stays, behind "Show archived" on
                the devices page. This cannot be undone.
              </>
            ) : (
              <>
                Takes a final snapshot and starts its retention clock, then terminates any live
                terminal session. This is one-way — there's no path back to a live device — but
                nothing is deleted: the device stays visible on this page behind "Show archived",
                and its data can still be restored from Archive until the retention window expires.
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        {mutation.isError && (
          <p className="text-sm text-destructive">{errorWords(mutation.error)}</p>
        )}

        {result &&
          (result.snapshotId && result.retentionExpiresAt ? (
            <p className="text-sm">
              Archived. Final snapshot <span className="font-mono">{result.snapshotId}</span>{" "}
              retained until{" "}
              <span className="font-medium">
                {new Date(result.retentionExpiresAt).toLocaleDateString()}
              </span>
              .
            </p>
          ) : (
            <p className="text-sm">Archived. Its access is revoked and the record stays.</p>
          ))}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {result ? "Close" : "Cancel"}
          </Button>
          {!result && (
            <Button
              type="button"
              variant="destructive"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate()}
            >
              {mutation.isPending ? "Archiving…" : "Archive"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
