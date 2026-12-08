import { Effect, Layer } from "effect";
import { Db } from "../../db/layer";
import { type AttestationMethod, AttestationRegistryTag } from "./AttestationMethod";
import { deviceCredentialAttestation, enrollTokenAttestation } from "./EnrollTokenAttestation";
import { joinTokenAttestation } from "./JoinTokenAttestation";
import { managedIdentityAttestationEffect } from "./managed-identity";

/**
 * Wires every `AttestationMethod` implementation into the registry the
 * `/attest` endpoint dispatches against (see `AttestationMethod.ts` for why
 * this is a map behind one `Context.Tag` rather than one tag per method).
 *
 * `join_token` is the legacy stateless key, kept so devices that hold one keep
 * working. `enroll_token` and `device_credential` replace it for new devices
 * (decision D8, `EnrollTokenAttestation.ts`).
 *
 * Feature units adding a new method (e.g. a future bare-metal
 * implementation) append it to the `methods` array below.
 */
export const AttestationRegistryLive = Layer.effect(
  AttestationRegistryTag,
  Effect.gen(function* () {
    const db = yield* Db;
    const managedIdentity = yield* managedIdentityAttestationEffect;
    const methods: ReadonlyArray<AttestationMethod> = [
      managedIdentity,
      joinTokenAttestation,
      enrollTokenAttestation(db),
      deviceCredentialAttestation(db),
    ];
    return new Map(methods.map((method) => [method.method, method] as const));
  }),
);
