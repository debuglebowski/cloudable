import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { devicesKeys } from "@/api/devices";
import { profileKeys, setDeviceProfile, useProfiles } from "@/api/profiles";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errorWords } from "@/lib/api-client";

const NO_PROFILE = "none";

/**
 * Moves a device to another profile, or off one. Admin only, and recorded. A profile that
 * locks a different provider, region, size or image is refused by the server: those are fixed
 * when a device is created.
 */
export function DeviceProfileDialog({
  open,
  onOpenChange,
  deviceId,
  currentProfileId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deviceId: string;
  currentProfileId: string | null;
}) {
  const queryClient = useQueryClient();
  const profilesQuery = useProfiles({ enabled: open });
  const usable = (profilesQuery.data ?? []).filter((p) => p.archivedAt === null);
  const [target, setTarget] = useState(currentProfileId ?? NO_PROFILE);

  useEffect(() => {
    if (open) setTarget(currentProfileId ?? NO_PROFILE);
  }, [open, currentProfileId]);

  const move = useMutation({
    mutationFn: () => setDeviceProfile(deviceId, target === NO_PROFILE ? null : target),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.all });
      void queryClient.invalidateQueries({ queryKey: profileKeys.all });
      toast.success("Profile changed");
      onOpenChange(false);
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) move.reset();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change profile</DialogTitle>
          <DialogDescription>
            The device's settings and packages then come from the new profile, unless it overrides
            them. The change is recorded.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <Label htmlFor="device-profile">Profile</Label>
          <Select value={target} onValueChange={setTarget}>
            <SelectTrigger id="device-profile">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_PROFILE}>No profile</SelectItem>
              {usable.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {move.isError && <p className="text-sm text-destructive">{errorWords(move.error)}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={move.isPending || target === (currentProfileId ?? NO_PROFILE)}
            onClick={() => move.mutate()}
          >
            {move.isPending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
