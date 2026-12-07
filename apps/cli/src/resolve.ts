// ---------------------------------------------------------------------------
// Names to ids.
//
// Every endpoint takes a UUID, but nobody remembers one. A command that takes
// `<device>` accepts either, resolving a name through the list the caller can
// already see. An ambiguous name is refused rather than guessed at.
// ---------------------------------------------------------------------------
import type { ListDevicesResponse, DeviceSummary } from "@cloudable/contracts";
import { CliError, EXIT } from "./errors";
import { authenticatedApiRequest, query } from "./http-client";
import { listPeople } from "./identity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeId(value: string): boolean {
  return UUID.test(value);
}

/** One page big enough that a person's org fits in it; `hasMore` is reported if not. */
const LOOKUP_LIMIT = 200;

export async function listDevices(limit?: number, cursor?: string): Promise<ListDevicesResponse> {
  return authenticatedApiRequest<ListDevicesResponse>(
    `/api/v1/devices${query({ limit, cursor })}`,
  );
}

export async function resolveDevice(nameOrId: string): Promise<DeviceSummary | undefined> {
  if (looksLikeId(nameOrId)) return undefined;
  const page = await listDevices(LOOKUP_LIMIT);
  const exact = page.items.filter((m) => m.name === nameOrId);
  const matches =
    exact.length > 0
      ? exact
      : page.items.filter((m) => m.name.toLowerCase() === nameOrId.toLowerCase());

  if (matches.length > 1) {
    throw new CliError(
      `'${nameOrId}' matches ${matches.length} devices. Use the id:\n${matches.map((m) => `  ${m.id}  ${m.name}`).join("\n")}`,
      EXIT.conflict,
    );
  }
  const match = matches[0];
  if (!match) {
    throw new CliError(
      `no device named '${nameOrId}'${page.pageInfo.hasMore ? ` in the first ${LOOKUP_LIMIT}` : ""}.\n\nRun \`cloudable devices list\` to see them.`,
      EXIT.notFound,
    );
  }
  return match;
}

/** The id to put in a request path, whether a name or an id was typed. */
export async function deviceId(nameOrId: string): Promise<string> {
  const device = await resolveDevice(nameOrId);
  return device?.id ?? nameOrId;
}

export async function personId(emailOrId: string): Promise<string> {
  if (looksLikeId(emailOrId)) return emailOrId;
  const people = await listPeople();
  const match = people.find((p) => p.email.toLowerCase() === emailOrId.toLowerCase());
  if (!match) {
    throw new CliError(
      `no person with email '${emailOrId}'.\n\nRun \`cloudable people list\` to see them.`,
      EXIT.notFound,
    );
  }
  return match.id;
}
