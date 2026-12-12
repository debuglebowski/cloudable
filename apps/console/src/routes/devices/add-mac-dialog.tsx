import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { addMac, devicesKeys } from "@/api/devices";
import { listPeople } from "@/api/people-directory";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { errorWords } from "@/lib/api-client";
import { useIsAdmin, useRoleSubject } from "@/lib/role";
import { MacPackageOption, SecretBlock } from "./device-enrollment-card";

export interface AddMacDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Add a Mac (`POST /api/v1/devices/physical`). Anyone signed in may: a member adds one for
 * themselves, an admin for any active person. The answer carries the enroll command, shown here
 * once. The Mac stays "Waiting for first check-in" until the command runs on it.
 */
export function AddMacDialog({ open, onOpenChange }: AddMacDialogProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const subject = useRoleSubject();
  const isAdmin = useIsAdmin();
  const [ownerPersonId, setOwnerPersonId] = useState<string>("");
  const [name, setName] = useState("");

  const peopleQuery = useQuery({
    queryKey: ["people-directory"],
    queryFn: listPeople,
    enabled: open && isAdmin,
  });
  const activePeople = (peopleQuery.data ?? []).filter((p) => p.active);
  const owner = ownerPersonId || subject?.personId || "";

  const mutation = useMutation({
    mutationFn: () =>
      addMac({
        // A member always adds for themselves; the control plane takes the caller then.
        ownerPersonId: isAdmin && owner !== subject?.personId ? owner : undefined,
        name,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: devicesKeys.lists() });
    },
  });
  const result = mutation.data;

  const close = () => {
    mutation.reset();
    setOwnerPersonId("");
    setName("");
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(true);
      }}
    >
      <DialogContent className="sm:max-w-xl">
        {result ? (
          <>
            <DialogHeader>
              <DialogTitle>Run this on the Mac</DialogTitle>
              <DialogDescription>
                Open Terminal on the Mac and run the command below. It asks for the Mac's password,
                then installs the Cloudable agent.
              </DialogDescription>
            </DialogHeader>
            <SecretBlock label="Enroll command" value={result.command} />
            {result.macPackage && <MacPackageOption pkg={result.macPackage} />}
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              <li>
                {result.macPackage
                  ? "The token in these commands works once."
                  : "The command works once."}
              </li>
              <li>
                It expires on{" "}
                <span className="font-medium text-foreground">
                  {new Date(result.expiresAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </span>
                , 7 days from now.
              </li>
              <li>It is shown only now. Copy it before you close this.</li>
              <li>If it is lost or expires, make a new enroll token on the Mac's page.</li>
            </ul>
            <DialogFooter>
              <Button
                type="button"
                onClick={() => {
                  const deviceId = result.device.id;
                  close();
                  void navigate({ to: "/devices/$deviceId", params: { deviceId } });
                }}
              >
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Add a Mac</DialogTitle>
              <DialogDescription>
                {isAdmin
                  ? "Add a Mac for a person. You get a command to run on it once."
                  : "Add your Mac. You get a command to run on it once."}{" "}
                Cloudable reads the Mac's state. It changes only Homebrew packages, and only through
                a recorded decision.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4">
              {isAdmin && (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="add-mac-owner">Owner</Label>
                  {peopleQuery.isLoading ? (
                    <Skeleton className="h-9 w-full" />
                  ) : (
                    <Select value={owner} onValueChange={setOwnerPersonId}>
                      <SelectTrigger id="add-mac-owner">
                        <SelectValue placeholder="Select a person" />
                      </SelectTrigger>
                      <SelectContent>
                        {activePeople.map((person) => (
                          <SelectItem key={person.id} value={person.id}>
                            {person.email}
                            {person.id === subject?.personId ? " (you)" : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              )}
              <div className="flex flex-col gap-2">
                <Label htmlFor="add-mac-name">Name</Label>
                <Input
                  id="add-mac-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Leave blank to name it for you"
                />
              </div>
            </div>

            {mutation.isError && (
              <p className="text-sm text-destructive">{errorWords(mutation.error)}</p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button
                type="button"
                disabled={mutation.isPending || !subject || (isAdmin && !owner)}
                onClick={() => mutation.mutate()}
              >
                {mutation.isPending ? "Adding…" : "Add Mac"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
