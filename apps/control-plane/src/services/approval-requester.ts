/**
 * Who asked for an approval, as an event actor: the person, or the identity provider when SCIM
 * started it (`payload.actorId`, set by `requestedByIdp`). Used for every event recorded on the
 * requester's behalf once the approval is carried out.
 */
export const requesterActor = (approval: {
  requestedByPersonId: string | null;
  payload?: unknown;
}): { actorType: "person" | "idp"; actorId: string } => {
  if (approval.requestedByPersonId !== null) {
    return { actorType: "person", actorId: approval.requestedByPersonId };
  }
  const payload = approval.payload as { actorId?: unknown } | null | undefined;
  return {
    actorType: "idp",
    actorId: typeof payload?.actorId === "string" ? payload.actorId : "scim",
  };
};
