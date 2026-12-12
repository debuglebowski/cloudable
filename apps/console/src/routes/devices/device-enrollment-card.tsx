import type {
  CreateEnrollTokenResponse,
  DeviceCredentialView,
  EnrollTokenView,
  MacPackageEnrollment,
} from "@cloudable/contracts";
import { Copy, KeyRound } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import {
  enrollmentErrorMessage,
  useCreateEnrollToken,
  useDeviceEnrollment,
  useRevokeDeviceCredential,
  useRevokeEnrollToken,
} from "@/api/enrollment";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const STATUS_VARIANT: Record<
  EnrollTokenView["status"] | DeviceCredentialView["status"],
  BadgeProps["variant"]
> = {
  active: "ok",
  used: "secondary",
  replaced: "secondary",
  revoked: "destructive",
  expired: "stale",
};

function formatDateTime(iso: string | null): string {
  return iso
    ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "—";
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Copied");
  } catch {
    toast.error("Could not copy. Select the text and copy it by hand.");
  }
}

type Revoking =
  | { kind: "token"; row: EnrollTokenView }
  | { kind: "credential"; row: DeviceCredentialView };

/**
 * Enrollment for one device (decision D8): single-use enroll tokens and the credential the
 * device got in exchange. The owner or an admin. Every change is recorded. The plain token
 * is shown once, right after it is created, and never listed.
 */
export function DeviceEnrollmentCard({
  deviceId,
  archived,
  lost = false,
}: {
  deviceId: string;
  archived: boolean;
  /** A Mac reported lost. The control plane refuses a new token until it is marked found. */
  lost?: boolean;
}) {
  const query = useDeviceEnrollment(deviceId, true);
  const create = useCreateEnrollToken(deviceId);
  const [created, setCreated] = useState<CreateEnrollTokenResponse | null>(null);
  const [revoking, setRevoking] = useState<Revoking | null>(null);
  const tokens = query.data?.enrollTokens ?? [];
  const credentials = query.data?.credentials ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" />
          Enrollment
        </CardTitle>
        <CardDescription>
          An enroll token lets this device prove who it is, once. The device swaps it for its own
          credential and uses that from then on. Revoke the credential to lock the device out.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex justify-end">
          <Button
            size="sm"
            disabled={archived || lost || create.isPending}
            title={
              archived
                ? "An archived device cannot enroll."
                : lost
                  ? "The Mac is reported lost. Mark it found first."
                  : undefined
            }
            onClick={() =>
              create.mutate(undefined, {
                onSuccess: setCreated,
                onError: (error) => toast.error(enrollmentErrorMessage(error)),
              })
            }
          >
            {create.isPending ? "Creating…" : "Create enroll token"}
          </Button>
        </div>
        {query.isError && (
          <p className="text-sm text-destructive">Couldn't load enroll tokens and credentials.</p>
        )}
        {/* Enrolled once, then cut off (revoked, or a Mac reported lost): say how back in. */}
        {!archived &&
          !lost &&
          credentials.length > 0 &&
          !credentials.some((row) => row.status === "active") &&
          !tokens.some((row) => row.status === "active") && (
            <p className="rounded-md bg-muted/50 px-3 py-2 text-sm">
              The device has no working credential, so its agent cannot check in. Create an enroll
              token and run its command on the device to enroll it again.
            </p>
          )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Credential</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Issued</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead className="w-24">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.isPending && (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton className="h-4 w-48" />
                </TableCell>
              </TableRow>
            )}
            {query.isSuccess && credentials.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  None. The device has not enrolled with a token.
                </TableCell>
              </TableRow>
            )}
            {credentials.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="font-mono text-xs">{row.id}</TableCell>
                <TableCell>
                  <Badge variant={STATUS_VARIANT[row.status]}>{row.status}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.createdAt)}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.lastUsedAt)}
                </TableCell>
                <TableCell className="text-right">
                  {row.status === "active" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRevoking({ kind: "credential", row })}
                    >
                      Revoke…
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Enroll token</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead className="w-24">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.isSuccess && tokens.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  No enroll tokens yet.
                </TableCell>
              </TableRow>
            )}
            {tokens.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="font-mono text-xs">{row.id}</TableCell>
                <TableCell>
                  <Badge variant={STATUS_VARIANT[row.status]}>{row.status}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.createdAt)}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.expiresAt)}
                </TableCell>
                <TableCell className="text-right">
                  {row.status === "active" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRevoking({ kind: "token", row })}
                    >
                      Revoke…
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
      <CreatedTokenDialog created={created} onClose={() => setCreated(null)} />
      <RevokeDialog deviceId={deviceId} target={revoking} onClose={() => setRevoking(null)} />
    </Card>
  );
}

function CreatedTokenDialog({
  created,
  onClose,
}: {
  created: CreateEnrollTokenResponse | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={created !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[680px]">
        <DialogHeader>
          <DialogTitle>Enroll token created</DialogTitle>
          <DialogDescription>
            This is the only time it is shown. It works once, until{" "}
            {formatDateTime(created?.enrollToken.expiresAt ?? null)}. Run the command on the device
            as an admin user. The agent then gets its own credential.
          </DialogDescription>
        </DialogHeader>
        {created && (
          <div className="flex flex-col gap-3">
            <SecretBlock label="Command" value={created.command} />
            <SecretBlock label="Token" value={created.token} />
            {created.macPackage && <MacPackageOption pkg={created.macPackage} />}
          </div>
        )}
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The other way onto a Mac: the installer package, for IT tools (Jamf, Kandji, Intune) or by
 * hand, then the agent's `enroll` subcommand with the token. Shown only when the control plane's
 * image carries a package. See docs/agents.md, "The installer package".
 */
export function MacPackageOption({ pkg }: { pkg: MacPackageEnrollment }) {
  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      <p className="text-sm font-medium">Or use the installer package</p>
      <p className="text-sm text-muted-foreground">
        For IT tools such as Jamf, Kandji or Intune, or by hand. Download{" "}
        <a href={pkg.url} className="font-medium text-foreground underline underline-offset-4">
          the package
        </a>
        , install it, then run the enroll command below on the Mac.{" "}
        {pkg.notarized
          ? "It is signed and notarized, so macOS opens it."
          : "It is not signed yet, so macOS blocks it when opened by hand. sudo installer -pkg works."}
      </p>
      <SecretBlock
        label="Enroll command, after the package is installed"
        value={pkg.enrollCommand}
      />
    </div>
  );
}

/** A one-time secret with a copy button. */
export function SecretBlock({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">{label}</span>
        <Button variant="ghost" size="sm" className="h-6 px-2" onClick={() => void copy(value)}>
          <Copy className="size-3.5" />
          Copy
        </Button>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
        {value}
      </pre>
    </div>
  );
}

function RevokeDialog({
  deviceId,
  target,
  onClose,
}: {
  deviceId: string;
  target: Revoking | null;
  onClose: () => void;
}) {
  const revokeToken = useRevokeEnrollToken(deviceId);
  const revokeCredential = useRevokeDeviceCredential(deviceId);
  const pending = revokeToken.isPending || revokeCredential.isPending;

  const confirm = () => {
    if (!target) return;
    const options = {
      onSuccess: () => {
        toast.success(target.kind === "token" ? "Enroll token revoked" : "Credential revoked");
        onClose();
      },
      onError: (error: unknown) => toast.error(enrollmentErrorMessage(error)),
    };
    if (target.kind === "token") revokeToken.mutate(target.row.id, options);
    else revokeCredential.mutate(target.row.id, options);
  };

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {target?.kind === "credential"
              ? "Revoke this credential?"
              : "Revoke this enroll token?"}
          </DialogTitle>
          <DialogDescription>
            {target?.kind === "credential"
              ? "The device's next attest fails, and its current session ends within 15 minutes. To let it back in, create a new enroll token and run its command on the device. This is recorded."
              : "Nobody can enroll with it after this. This is recorded."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={pending} onClick={confirm}>
            {pending ? "Revoking…" : "Revoke"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
