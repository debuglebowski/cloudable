import type { ReportLostRevoked } from "@cloudable/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { type Device, devicesKeys, markDeviceFound, reportDeviceLost } from "@/api/devices";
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

interface LostDialogProps {
  device: Device;
  /** True when the person asking owns the Mac: reporting it lost signs them out too. */
  isOwner: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** What reporting the Mac lost revoked, one line each, in words. */
export function revokedLines(revoked: ReportLostRevoked): string[] {
  return [
    `${plural(revoked.deviceCredentials, "agent credential", "agent credentials")} revoked`,
    `${plural(revoked.enrollTokens, "unused enroll token", "unused enroll tokens")} cancelled`,
    `${plural(revoked.certificates, "SSH certificate", "SSH certificates")} revoked`,
    `${plural(revoked.sessions, "live session", "live sessions")} ended`,
    revoked.signIn ? "The owner is signed out everywhere" : "No sign-in to revoke",
  ];
}

/**
 * Report a Mac lost (`POST /api/v1/devices/:id/report-lost`). The owner or an admin. Nothing
 * reaches the Mac: Cloudable takes away every access it gave, at once, and records it.
 */
export function ReportLostDialog({ device, isOwner, open, onOpenChange }: LostDialogProps) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => reportDeviceLost(device.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.detail(device.id) });
      void queryClient.invalidateQueries({ queryKey: devicesKeys.lists() });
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
          <DialogTitle>
            {result ? `${device.name} is reported lost` : `Report ${device.name} lost?`}
          </DialogTitle>
          {!result && (
            <DialogDescription>
              Do this if the Mac is lost or stolen. Cloudable cannot wipe it, so it takes away every
              access instead, right now.
            </DialogDescription>
          )}
        </DialogHeader>

        {result ? (
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {revokedLines(result.revoked).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>The Mac's agent is cut off.</li>
            <li>Unused enroll tokens are cancelled.</li>
            <li>
              The owner is signed out everywhere
              {isOwner ? ". That includes you, here." : "."}
            </li>
            <li>The owner's SSH certificates are revoked and their live sessions end.</li>
          </ul>
        )}

        {mutation.isError && (
          <p className="text-sm text-destructive">{errorWords(mutation.error)}</p>
        )}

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
              {mutation.isPending ? "Reporting…" : "Report lost"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Mark a lost Mac found (`POST /api/v1/devices/:id/mark-found`). The owner or an admin. Restores
 * nothing: the Mac enrolls again with a new enroll token, and the owner signs in again.
 */
export function MarkFoundDialog({ device, open, onOpenChange }: Omit<LostDialogProps, "isOwner">) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => markDeviceFound(device.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.detail(device.id) });
      void queryClient.invalidateQueries({ queryKey: devicesKeys.lists() });
      onOpenChange(false);
    },
  });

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
          <DialogTitle>Mark {device.name} found?</DialogTitle>
          <DialogDescription>
            This clears the lost mark and nothing else. Nothing is restored. To report again, the
            Mac must be enrolled again with a new enroll token from this page.
          </DialogDescription>
        </DialogHeader>

        {mutation.isError && (
          <p className="text-sm text-destructive">{errorWords(mutation.error)}</p>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? "Marking…" : "Mark found"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
