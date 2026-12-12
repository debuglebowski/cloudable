import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckSquare, Clock, Mail, Plus, Shield, Tag, Users, Workflow } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ROLES_MANAGED_BY_IDP, useRolesFromIdp } from "@/api/auth";
import type { Person } from "@/api/people";
import {
  isManuallyManaged,
  listPeople,
  peopleKeys,
  setPersonActive,
  updatePerson,
} from "@/api/people";
import { PersonAvatar } from "@/components/person-avatar";
import { TableHeaderIcon } from "@/components/table-header-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { AddPersonDialog } from "./add-person-dialog";
import { DeactivatePersonDialog } from "./deactivate-person-dialog";
import { EditableCell } from "./editable-cell";
import { OffboardPersonDialog } from "./offboard-person-dialog";

function formatAddedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * People — the system of record for who can own devices. A `source: "scim"` row's email and
 * status are read-only here; its role is not. Real backend — see
 * `src/api/people.ts`. "Offboard" (any active person) is distinct from "Deactivate"
 * (manual people only) — see `offboard-person-dialog.tsx`'s own doc comment.
 */
export function PeoplePage() {
  const queryClient = useQueryClient();
  const {
    data: people,
    isLoading,
    isError,
  } = useQuery({
    queryKey: peopleKeys.list(),
    queryFn: listPeople,
  });

  const rolesFromIdp = useRolesFromIdp();
  const [addOpen, setAddOpen] = useState(false);
  const [deactivateTarget, setDeactivateTarget] = useState<Person | null>(null);
  const [offboardTarget, setOffboardTarget] = useState<Person | null>(null);

  const invalidatePeople = () =>
    void queryClient.invalidateQueries({ queryKey: peopleKeys.list() });

  const updateMutation = useMutation({
    mutationFn: (vars: {
      id: string;
      patch: { email?: string; role?: string; approver?: boolean };
    }) => updatePerson(vars.id, vars.patch),
    onSuccess: (_result, vars) => {
      invalidatePeople();
      if (vars.patch.approver !== undefined) {
        toast.success(vars.patch.approver ? "Now an approver" : "No longer an approver");
      }
    },
  });

  const activeMutation = useMutation({
    mutationFn: (vars: { id: string; active: boolean }) => setPersonActive(vars.id, vars.active),
    onSuccess: (_result, vars) => {
      invalidatePeople();
      toast.success(vars.active ? "Person reactivated" : "Person deactivated");
    },
    // No onError toast — `mutationError` below already renders it inline, same as
    // `updateMutation`.
  });

  const mutationError = updateMutation.error ?? activeMutation.error;

  return (
    // h-full min-h-0 + the table wrapper below: bounds this page to `main`'s
    // real available height instead of an arbitrary vh fraction — see
    // devices-page.tsx's identical comment.
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex shrink-0 items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">People</h1>
          <p className="max-w-prose text-sm text-muted-foreground">
            System of record for who can own devices. People synced from Entra get their email, name
            and status from there; their role is still set here.
          </p>
          {rolesFromIdp && (
            <p className="max-w-prose text-sm text-muted-foreground">
              {ROLES_MANAGED_BY_IDP} Each sign-in sets the person's role and approver flag.
            </p>
          )}
        </div>
        <Button onClick={() => setAddOpen(true)}>
          <Plus />
          Add person
        </Button>
      </div>

      {mutationError && (
        <p className="shrink-0 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {mutationError.message}
        </p>
      )}

      {/* Shadow, not a bare bg-card box — see Card's own comment for the
          exact value and why there's no border alongside it. min-h-0, no
          flex-1: shrinks to the real available space when content
          overflows, collapses to content otherwise — see
          devices-page.tsx's identical comment. */}
      <div className="min-h-0 overflow-hidden rounded-2xl border border-muted-foreground/20 bg-card shadow-[0_4px_12px_0_rgba(0,0,0,0.08)]">
        {isLoading || isError || (people?.length ?? 0) > 0 ? (
          <Table containerClassName="h-full max-h-none">
            <TableHeader>
              <TableRow>
                <TableHead>
                  <span className="flex items-center gap-1.5">
                    <TableHeaderIcon icon={Mail} />
                    Email
                  </span>
                </TableHead>
                <TableHead>
                  <span className="flex items-center gap-1.5">
                    <TableHeaderIcon icon={Shield} />
                    Role
                  </span>
                </TableHead>
                <TableHead>
                  <span className="flex items-center gap-1.5" title="Can decide approval requests">
                    <TableHeaderIcon icon={CheckSquare} />
                    Approver
                  </span>
                </TableHead>
                <TableHead>
                  <span className="flex items-center gap-1.5">
                    <TableHeaderIcon icon={Tag} />
                    Status
                  </span>
                </TableHead>
                <TableHead>
                  <span className="flex items-center gap-1.5">
                    <TableHeaderIcon icon={Workflow} />
                    Source
                  </span>
                </TableHead>
                <TableHead>
                  <span className="flex items-center gap-1.5">
                    <TableHeaderIcon icon={Clock} />
                    Added
                  </span>
                </TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading &&
                Array.from({ length: 5 }, (_, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed-count skeleton placeholder rows, never reordered.
                  <TableRow key={i}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Skeleton className="size-6 rounded-full" />
                        <Skeleton className="h-4 w-40" />
                      </div>
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-16" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="size-4 rounded" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-5 w-16 rounded-md" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-5 w-24 rounded-md" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell className="text-right">
                      <Skeleton className="ml-auto h-7 w-20" />
                    </TableCell>
                  </TableRow>
                ))}
              {isError && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-destructive">
                    Couldn&apos;t load people. Try refreshing the page.
                  </TableCell>
                </TableRow>
              )}
              {people?.map((person) => {
                const isManual = isManuallyManaged(person);
                return (
                  <TableRow key={person.id}>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <PersonAvatar name={person.displayName ?? person.email} />
                        {isManual ? (
                          <EditableCell
                            value={person.email}
                            onSave={(next) =>
                              updateMutation.mutate({ id: person.id, patch: { email: next } })
                            }
                          />
                        ) : (
                          <span className="flex flex-col">
                            <span>{person.email}</span>
                            {person.displayName && (
                              <span className="text-xs text-muted-foreground">
                                {person.displayName}
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {/* SCIM sends no roles: a synced person's role is set here too. */}
                      {!rolesFromIdp ? (
                        <EditableCell
                          value={person.role}
                          onSave={(next) =>
                            updateMutation.mutate({ id: person.id, patch: { role: next } })
                          }
                        />
                      ) : (
                        <span
                          className="capitalize"
                          title={rolesFromIdp ? ROLES_MANAGED_BY_IDP : undefined}
                        >
                          {person.role}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {/* A flag on top of the role. Approvers decide approval requests, but
                          never their own, one about themselves, or one about their device. */}
                      <Checkbox
                        aria-label={`${person.email} is an approver`}
                        checked={person.approver}
                        disabled={rolesFromIdp || updateMutation.isPending}
                        title={rolesFromIdp ? ROLES_MANAGED_BY_IDP : undefined}
                        onCheckedChange={(checked) =>
                          updateMutation.mutate({
                            id: person.id,
                            patch: { approver: checked === true },
                          })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <Badge variant={person.active ? "ok" : "secondary"} dot={!person.active}>
                        {person.active ? "Active" : "Deactivated"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {isManual ? (
                        <Badge variant="outline">Manual</Badge>
                      ) : (
                        <Badge
                          variant="secondary"
                          title="Email, name and status come from Entra over SCIM. Role is set here."
                        >
                          Synced from Entra
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {formatAddedAt(person.createdAt)}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        {person.active && (
                          // outline, not destructive — this only opens the confirmation dialog,
                          // which already carries its own `variant="destructive"` confirm button
                          // (offboard-person-dialog.tsx) once the person has actually committed.
                          // Matches Access's identical "row button opens a destructive dialog"
                          // pattern (Revoke/Terminate are both `outline` triggers too) — a
                          // permanent solid-red button on every active row was pre-alarming
                          // before the real decision point, and the one place in the app that
                          // styled this differently from everywhere else.
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setOffboardTarget(person)}
                          >
                            Offboard
                          </Button>
                        )}
                        {isManual ? (
                          person.active ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setDeactivateTarget(person)}
                            >
                              Deactivate
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => activeMutation.mutate({ id: person.id, active: true })}
                            >
                              Reactivate
                            </Button>
                          )
                        ) : (
                          <span
                            className="text-xs text-muted-foreground"
                            title="Disable or enable them in Entra."
                          >
                            Managed in Entra
                          </span>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <EmptyState
            icon={Users}
            title="No people yet"
            description="People who can own devices will appear here."
          />
        )}
      </div>

      <AddPersonDialog open={addOpen} onOpenChange={setAddOpen} />

      <DeactivatePersonDialog
        person={deactivateTarget}
        onOpenChange={(open) => {
          if (!open) setDeactivateTarget(null);
        }}
        onConfirm={(person) => {
          activeMutation.mutate({ id: person.id, active: false });
          setDeactivateTarget(null);
        }}
      />

      <OffboardPersonDialog
        person={offboardTarget}
        onOpenChange={(open) => {
          if (!open) setOffboardTarget(null);
        }}
      />
    </div>
  );
}
