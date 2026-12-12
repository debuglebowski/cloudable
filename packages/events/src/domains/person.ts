import type { EventEnvelope } from "../envelope";

/**
 * Person events: a device has exactly one owner, always a person.
 * These events track person lifecycle and role changes.
 */
export type PersonEvent =
  | (EventEnvelope & {
      type: "person.added";
      payload: {
        email: string;
        /** `idp`: added by their first sign-in through the identity provider. */
        source: "manual" | "scim" | "idp";
        /** Optional for compatibility with previously recorded events. */
        personId?: string;
        role?: string;
        approver?: boolean;
        /** SCIM only: the identity provider's id for the person (Entra's object id). */
        externalId?: string;
      };
    })
  | (EventEnvelope & {
      type: "person.activated";
      payload: { personId?: string; role?: string; approver?: boolean };
    })
  | (EventEnvelope & {
      type: "person.deactivated";
      /**
       * `source` is the person's source at the time. Since 2026-12 deactivation also signs the
       * person out everywhere. Events from then on carry `personId` and the counts of SSH
       * certificates revoked and live sessions ended.
       */
      payload: {
        source: "manual" | "scim" | "idp";
        personId?: string;
        certificatesRevoked?: number;
        sessionsEnded?: number;
      };
    })
  | (EventEnvelope & {
      type: "person.role_changed";
      payload: { previous: string; current: string; personId?: string };
    })
  | (EventEnvelope & {
      type: "person.email_changed";
      /** Every console session and CLI token the person held is revoked in the same change. */
      payload: { previous: string; current: string; personId?: string };
    })
  | (EventEnvelope & {
      type: "person.name_changed";
      /** The identity provider sent a new display name over SCIM. Null means none. */
      payload: { personId: string; previous: string | null; current: string | null };
    })
  | (EventEnvelope & {
      type: "person.scim_linked";
      /**
       * SCIM took over a person who already existed (added by hand or at first sign-in), matched
       * by email, or the identity provider sent a new `externalId` for a SCIM person. From then on
       * the identity provider manages their email, name and whether they are active.
       */
      payload: {
        personId: string;
        externalId: string | null;
        previousSource: "manual" | "scim" | "idp";
        previousExternalId: string | null;
      };
    })
  | (EventEnvelope & {
      type: "person.approver_changed";
      payload: { previous: boolean; current: boolean; personId?: string };
    });
