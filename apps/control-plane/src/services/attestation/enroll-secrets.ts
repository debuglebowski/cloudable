// ---------------------------------------------------------------------------
// The two random secrets of enrollment (decision D8): the single-use enroll token a person
// creates, and the device credential a device gets in exchange. Both are 32 random bytes
// behind a fixed prefix, so the agent can tell them apart from a legacy `jt.` join token.
//
// Only the SHA-256 hash is stored. The secrets are long and random, so a slow password hash
// adds nothing: nobody can guess one, and a database leak gives hashes no one can reverse.
// ---------------------------------------------------------------------------
import * as crypto from "node:crypto";
import { DEVICE_CREDENTIAL_PREFIX, ENROLL_TOKEN_PREFIX } from "@cloudable/contracts";

const randomSecret = (prefix: string): string =>
  `${prefix}${crypto.randomBytes(32).toString("base64url")}`;

export const newEnrollToken = (): string => randomSecret(ENROLL_TOKEN_PREFIX);

export const newDeviceCredential = (): string => randomSecret(DEVICE_CREDENTIAL_PREFIX);

/** Hex SHA-256. What `enroll_tokens.token_hash` and `device_credentials.credential_hash` hold. */
export const hashSecret = (secret: string): string =>
  crypto.createHash("sha256").update(secret, "utf8").digest("hex");

/** 43 base64url characters after the prefix: the length `randomSecret` makes. */
const SECRET_BODY = /^[A-Za-z0-9_-]{43}$/;

/** Shape check before any database read, so garbage never reaches a query. */
export const hasShape = (secret: string, prefix: string): boolean =>
  secret.startsWith(prefix) && SECRET_BODY.test(secret.slice(prefix.length));
