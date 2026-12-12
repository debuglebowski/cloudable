import type { CreateScimTokenResponse, ScimToken } from "@cloudable/contracts";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { lastSync, useCreateScimToken, useRevokeScimToken, useScimTokens } from "@/api/scim";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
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
import { errorWords } from "@/lib/api-client";

import { SecretBlock } from "../devices/device-enrollment-card";

function formatDateTime(iso: string | null): string {
  return iso
    ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : "—";
}

/**
 * Directory sync from Microsoft Entra ID over SCIM. Entra adds, changes and disables people;
 * Cloudable records each change. The admin creates a token here and pastes it, with the Tenant
 * URL, into the enterprise app's Provisioning page. See docs/access.md, "SCIM provisioning".
 */
export function ScimSection() {
  const query = useScimTokens();
  const create = useCreateScimToken();
  const [created, setCreated] = useState<CreateScimTokenResponse | null>(null);
  const [revoking, setRevoking] = useState<ScimToken | null>(null);
  const tokens = query.data?.items ?? [];
  const synced = lastSync(tokens);

  return (
    <Card data-testid="scim-section">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RefreshCw className="size-4" />
          Directory sync (SCIM)
        </CardTitle>
        <CardDescription className="max-w-prose">
          Entra adds people, changes their email and name, and disables them. Disabling one signs
          them out and requests offboarding for their devices.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
          <div className="flex flex-col gap-1">
            {query.data ? (
              <SecretBlock label="Tenant URL" value={query.data.endpoint} />
            ) : (
              <Skeleton className="h-9 w-full" />
            )}
          </div>
          <Button
            size="sm"
            disabled={create.isPending}
            onClick={() =>
              create.mutate(undefined, {
                onSuccess: setCreated,
                onError: (error) => toast.error(errorWords(error)),
              })
            }
          >
            {create.isPending ? "Creating…" : "Create token"}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          Last sync:{" "}
          <span className="text-foreground">{synced ? formatDateTime(synced) : "never"}</span>
        </p>
        {query.isError && (
          <p className="text-sm text-destructive">
            {errorWords(query.error, "Couldn't load SCIM tokens.")}
          </p>
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Token</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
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
            {query.isSuccess && tokens.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-sm text-muted-foreground">
                  No tokens yet. Create one to set up provisioning in Entra.
                </TableCell>
              </TableRow>
            )}
            {tokens.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="font-mono text-xs">{row.id}</TableCell>
                <TableCell>
                  {row.revokedAt === null ? (
                    <Badge variant="ok">active</Badge>
                  ) : (
                    <Badge variant="destructive">revoked</Badge>
                  )}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.createdAt)}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatDateTime(row.lastUsedAt)}
                </TableCell>
                <TableCell className="text-right">
                  {row.revokedAt === null && (
                    <Button variant="ghost" size="sm" onClick={() => setRevoking(row)}>
                      Revoke…
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
      <CreatedDialog created={created} onClose={() => setCreated(null)} />
      <RevokeDialog token={revoking} onClose={() => setRevoking(null)} />
    </Card>
  );
}

function CreatedDialog({
  created,
  onClose,
}: {
  created: CreateScimTokenResponse | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={created !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[680px]">
        <DialogHeader>
          <DialogTitle>SCIM token created</DialogTitle>
          <DialogDescription>
            This is the only time it is shown. In Entra, open the enterprise app, then Provisioning.
            Set the mode to Automatic and paste both values below.
          </DialogDescription>
        </DialogHeader>
        {created && (
          <div className="flex flex-col gap-3">
            <SecretBlock label="Tenant URL" value={created.endpoint} />
            <SecretBlock label="Secret Token" value={created.token} />
          </div>
        )}
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RevokeDialog({ token, onClose }: { token: ScimToken | null; onClose: () => void }) {
  const revoke = useRevokeScimToken();
  return (
    <AlertDialog open={token !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Revoke this SCIM token?</AlertDialogTitle>
          <AlertDialogDescription>
            Entra's provisioning fails until it has a new token. People already synced stay as they
            are. Recorded.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={revoke.isPending}
            onClick={() => {
              if (!token) return;
              revoke.mutate(token.id, {
                onSuccess: () => toast.success("Token revoked"),
                onError: (error) => toast.error(errorWords(error)),
              });
            }}
          >
            Revoke
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
