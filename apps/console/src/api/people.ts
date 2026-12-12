import { useQuery } from "@tanstack/react-query";

import { useSessionQuery } from "@/api/auth";
import { ApiError, apiGet, apiPatch, apiPost } from "@/lib/api-client";

/**
 * People API layer — wired to the real `apps/control-plane/src/http/routes/
 * people.ts`, added specifically to back this page (create/update/
 * deactivate), not just the read-only directory lookup other domains use
 * (`@/api/people-directory.ts`).
 */

export type PersonSource = "manual" | "scim" | "idp";

export interface Person {
  id: string;
  orgId: string;
  email: string;
  /** The name the identity provider sent over SCIM. Null for anyone else. */
  displayName: string | null;
  source: PersonSource;
  active: boolean;
  role: string;
  /** A flag on top of the role: may decide approval requests. */
  approver: boolean;
  createdAt: string;
  deactivatedAt: string | null;
}

/** Domain-first query key tuples, per project convention. */
export const peopleKeys = {
  all: ["people"] as const,
  list: () => [...peopleKeys.all, "list"] as const,
};

/**
 * Whether email and active status are edited here. A person synced from Entra over SCIM has
 * those from the identity provider; role and approver stay editable for everyone.
 */
export function isManuallyManaged(person: Person): boolean {
  // `idp`: added by their first sign-in. Nothing syncs them, so they are managed here.
  return person.source !== "scim";
}

/** What the control plane says when a synced field is changed here. */
export const MANAGED_BY_SCIM = "Managed by your identity provider (SCIM).";

export async function listPeople(): Promise<Person[]> {
  const res = await apiGet<{ items: Person[] }>("/api/v1/people");
  return res.items;
}

export interface AddPersonInput {
  email: string;
  role: string;
}

/** Manually-added people always start active with `source: "manual"` — enforced server-side. */
export async function addPerson(input: AddPersonInput): Promise<Person> {
  try {
    return await apiPost<Person>("/api/v1/people", {
      email: input.email,
      role: input.role,
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      throw new Error(`${input.email} is already in People`);
    }
    throw err;
  }
}

export interface UpdatePersonInput {
  email?: string;
  role?: string;
  approver?: boolean;
}

/** A SCIM person's email is the identity provider's: the endpoint answers 409 for it. */
export async function updatePerson(id: string, patch: UpdatePersonInput): Promise<Person> {
  try {
    return await apiPatch<Person>(`/api/v1/people/${id}`, patch);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      throw new Error(MANAGED_BY_SCIM);
    }
    throw err;
  }
}

/**
 * Sets active/deactivated status. Deactivating stamps `deactivatedAt`; reactivating clears it.
 * Deactivating signs the person out everywhere. Refused (409) for a person synced over SCIM:
 * the identity provider decides whether they are active.
 */
export async function setPersonActive(id: string, active: boolean): Promise<Person> {
  try {
    return await apiPatch<Person>(`/api/v1/people/${id}/active`, { active });
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      throw new Error(MANAGED_BY_SCIM);
    }
    throw err;
  }
}

/**
 * Who the signed-in person is, including their role. Used to tell someone, before they try, that
 * a setting is read-only for them. The control plane decides for real on every change.
 */
export function useMe() {
  // Keyed by who is signed in, and only asked once someone is: the role of the last person to
  // use this tab must never decide what the next one sees, and the login page has nobody to ask
  // about.
  const session = useSessionQuery();
  const email = session.data?.user.email;
  return useQuery({
    queryKey: [...peopleKeys.all, "me", email] as const,
    queryFn: () => apiGet<Person>("/api/v1/me"),
    staleTime: 60_000,
    enabled: email !== undefined,
  });
}
