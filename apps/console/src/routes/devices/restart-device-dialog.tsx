import { useMutation, useQueryClient } from "@tanstack/react-query";

import { type Device, devicesKeys, restartDevice } from "@/api/devices";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface RestartDeviceDialogProps {
  device: Device;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Real `POST /api/v1/devices/:id/restart` — reboots the device's underlying
 * compute in place. Same identity and declared packages throughout; only ends
 * any live terminal/SSH session against it.
 */
export function RestartDeviceDialog({ device, open, onOpenChange }: RestartDeviceDialogProps) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => restartDevice(device.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.detail(device.id) });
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
          <DialogTitle>Restart {device.name}?</DialogTitle>
          <DialogDescription>
            Reboots the device's underlying compute. Any active terminal or SSH session against it
            ends immediately; the device keeps its identity and declared packages.
          </DialogDescription>
        </DialogHeader>

        {mutation.isError && (
          <p className="text-sm text-destructive">
            {mutation.error instanceof Error ? mutation.error.message : "Something went wrong."}
          </p>
        )}

        {result && <p className="text-sm">Device restarted.</p>}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {result ? "Close" : "Cancel"}
          </Button>
          {!result && (
            <Button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
              {mutation.isPending ? "Restarting…" : "Restart"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
