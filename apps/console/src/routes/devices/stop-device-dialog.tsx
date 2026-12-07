import { useMutation, useQueryClient } from "@tanstack/react-query";

import { type Device, devicesKeys, setDevicePower } from "@/api/devices";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface StopDeviceDialogProps {
  device: Device;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * `POST /api/v1/devices/:id/stop`. Stopping saves money and loses nothing, so there is no
 * approval, only this confirmation. The stop itself runs in the background; the page shows
 * "Stopping" until it is done.
 */
export function StopDeviceDialog({ device, open, onOpenChange }: StopDeviceDialogProps) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => setDevicePower(device.id, "stop"),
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
          <DialogTitle>Stop {device.name}?</DialogTitle>
          <DialogDescription>
            Open sessions end and the device stops costing compute. Nothing on it is lost, and you
            can start it again at any time.
          </DialogDescription>
        </DialogHeader>

        {mutation.isError && (
          <p className="text-sm text-destructive">
            {mutation.error instanceof Error ? mutation.error.message : "Something went wrong."}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? "Stopping…" : "Stop"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
