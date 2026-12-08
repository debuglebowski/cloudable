import { useNavigate } from "@tanstack/react-router";

import { useMintSession } from "@/api/access";
import type { Device } from "@/api/devices";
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

export interface ConnectTerminalDialogProps {
  device: Device;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The OS user is chosen server-side (`DEVICE_OS_USER`), not here. This dialog used to send
 * `"root"` and the server took it, which made every web terminal session a root shell;
 * the field is off the wire entirely now.
 *
 * Real `POST /api/v1/access/sessions` (method: "terminal") — mints a session token, then
 * navigates to the terminal page, which attaches to it over a websocket. A
 * fresh mint every time this dialog submits: rejoining an *existing* session is a separate,
 * simpler path (the Access page's own "Connect" action on an already-open session row —
 * see `routes/access/page.tsx`), which skips this dialog entirely since there's nothing
 * left to ask.
 */
export function ConnectTerminalDialog({ device, open, onOpenChange }: ConnectTerminalDialogProps) {
  const navigate = useNavigate();
  const mutation = useMintSession();

  function handleOpenChange(next: boolean) {
    if (!next) mutation.reset();
    onOpenChange(next);
  }

  function handleConnect() {
    mutation.mutate(
      { targetDeviceId: device.id, method: "terminal" },
      {
        onSuccess: (session) => {
          handleOpenChange(false);
          void navigate({
            to: "/devices/$deviceId/sessions/$sessionId/terminal",
            params: { deviceId: device.id, sessionId: session.sessionId },
          });
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect to {device.name}</DialogTitle>
          <DialogDescription>
            Opens a web terminal routed through the tunnel daemon, never a public endpoint. The
            session runs as the device's own Unix user and is tied to your signed-in identity.
          </DialogDescription>
        </DialogHeader>
        {mutation.isError && (
          <p className="text-sm text-destructive">
            {errorWords(mutation.error, "Couldn't connect.")}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={mutation.isPending} onClick={handleConnect}>
            {mutation.isPending ? "Connecting…" : "Connect"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
