import type { EventEnvelope } from "../envelope";

/**
 * Org-level events: org lifecycle and org-scoped integrations (IdP, cloud,
 * secret store).
 */
export type OrgEvent =
  | (EventEnvelope & {
      type: "org.scim_token_created";
      /** An admin created a SCIM token for the identity provider. Ids only, never the token. */
      payload: { tokenId: string };
    })
  | (EventEnvelope & {
      type: "org.scim_token_revoked";
      payload: { tokenId: string };
    })
  | (EventEnvelope & {
      type: "org.created";
      payload: { name: string };
    })
  | (EventEnvelope & {
      type: "org.setting_changed";
      payload: {
        key: string;
        previous: unknown;
        current: unknown;
        level: "org" | "device";
      };
    })
  | (EventEnvelope & {
      type: "org.integration_connected";
      payload: { kind: "idp" | "cloud" | "secret_store"; identifier: string };
    })
  | (EventEnvelope & {
      type: "org.integration_removed";
      payload: { kind: "idp" | "cloud" | "secret_store"; identifier: string };
    })
  | (EventEnvelope & {
      type: "org.apt_repository_added";
      /** An approved apt repository was added. `approvalId` is the decision behind it. */
      payload: {
        repositoryId: string;
        name: string;
        url: string;
        suite: string;
        components: string[];
        fingerprint: string;
        approvalId: string;
      };
    })
  | (EventEnvelope & {
      type: "org.apt_repository_removed";
      payload: { repositoryId: string; name: string; fingerprint: string; approvalId: string };
    })
  | (EventEnvelope & {
      type: "org.events_expired";
      /**
       * Written by the retention sweep each time it deletes events for an org. The
       * only trace a deletion leaves, so it carries counts and the cutoff only —
       * never anything copied from the events it removed.
       */
      payload: {
        /** Events older than this (ISO 8601) were eligible. */
        cutoff: string;
        /** The org's retention window, in days, when the sweep ran. */
        retentionDays: number;
        deletedCount: number;
      };
    })
  | (EventEnvelope & {
      type: "org.events_rewritten";
      /**
       * Written once per org by migration 0038, the machine -> device rename. That
       * migration is the one documented exception to append-only (invariants 2 and 11):
       * it renamed stored `machine.*` types to `device.*` and rewrote payload keys and
       * values that named a machine. This event is the trace it leaves. Actor `system`.
       */
      payload: {
        /** The migration that did the rewrite, e.g. `0038_device_rename`. */
        migration: string;
        /** Each type renamed in this org, with how many of this org's events had it. */
        typeRenames: { from: string; to: string; count: number }[];
        /** Every event row changed in this org: a renamed type, a rewritten payload, or both. */
        rewrittenCount: number;
      };
    });
