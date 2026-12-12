// ---------------------------------------------------------------------------
// `cloudable people *` and `cloudable offboard *`.
//
// A person synced from Entra (`source: scim`) has their email, name and
// active state from the identity provider: the API refuses to change those
// here, and that refusal ("Managed by your identity provider (SCIM).") is
// surfaced as-is. Role and approver stay editable. Offboarding is an approval-gated sequence over
// every device the person owns, so it reports per-device outcomes.
// ---------------------------------------------------------------------------
import { parseArgs, patchable, readSpec, required, requiredFlag } from "./args";
import { UsageError } from "./errors";
import { authenticatedApiRequest, patchJson, postJson } from "./http-client";
import { type PersonWire, listPeople } from "./identity";
import { dash, printEmpty, printFields, printJson, printTable, shortTime } from "./output";
import { usageFor } from "./program";
import { personId } from "./resolve";

interface OffboardResult {
  approvalId: string;
  status: "approved" | "pending" | "rejected" | "expired";
  devicesOffboarded: ReadonlyArray<string>;
  deviceFailures: ReadonlyArray<{ deviceId: string; reason: string }>;
}

function printPerson(person: PersonWire): void {
  printFields([
    ["id", person.id],
    ["email", person.email],
    ["name", dash(person.displayName)],
    ["role", person.role],
    ["approver", person.approver ? "yes" : "no"],
    ["source", person.source],
    ["active", person.active ? "yes" : "no"],
    ["created", shortTime(person.createdAt)],
    ["deactivated", shortTime(person.deactivatedAt)],
  ]);
}

export async function runPeopleListCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const people = await listPeople();
  if (args.booleans.has("json")) {
    printJson({ items: people });
    return;
  }
  if (people.length === 0) {
    printEmpty("people");
    return;
  }
  printTable(
    ["id", "email", "role", "approver", "source", "active"],
    people.map((p) => [
      p.id,
      p.email,
      p.role,
      p.approver ? "yes" : "no",
      p.source,
      p.active ? "yes" : "no",
    ]),
  );
}

export async function runPeopleCreateCommand(argv: ReadonlyArray<string>): Promise<void> {
  const usage = usageFor("people create --email <email> --role <role>");
  const args = parseArgs(argv, readSpec({ values: ["email", "role"] }));
  const person = await authenticatedApiRequest<PersonWire>(
    "/api/v1/people",
    postJson({
      email: requiredFlag(args, "email", usage),
      role: requiredFlag(args, "role", usage),
    }),
  );
  if (args.booleans.has("json")) {
    printJson(person);
    return;
  }
  printPerson(person);
}

export async function runPeopleUpdateCommand(argv: ReadonlyArray<string>): Promise<void> {
  const usage = usageFor(
    "people update <email|id> [--email <email>] [--role <role>] [--approver yes|no]",
  );
  const args = parseArgs(argv, readSpec({ values: ["email", "role", "approver"] }));
  const id = await personId(required(args, 0, "a person", usage));
  const payload: Record<string, string | boolean> = patchable(args, ["email", "role"]);
  const approver = args.flags.approver;
  if (approver !== undefined) {
    if (approver !== "yes" && approver !== "no") {
      throw new UsageError(`--approver takes yes or no\n\n${usage}`);
    }
    payload.approver = approver === "yes";
  }
  if (Object.keys(payload).length === 0) throw new UsageError(`nothing to change\n\n${usage}`);

  const person = await authenticatedApiRequest<PersonWire>(
    `/api/v1/people/${id}`,
    patchJson(payload),
  );
  if (args.booleans.has("json")) {
    printJson(person);
    return;
  }
  printPerson(person);
}

async function setActive(argv: ReadonlyArray<string>, active: boolean): Promise<void> {
  const verb = active ? "activate" : "deactivate";
  const args = parseArgs(argv, readSpec());
  const id = await personId(required(args, 0, "a person", usageFor(`people ${verb} <email|id>`)));
  const person = await authenticatedApiRequest<PersonWire>(
    `/api/v1/people/${id}/active`,
    patchJson({ active }),
  );
  if (args.booleans.has("json")) {
    printJson(person);
    return;
  }
  console.log(`${person.email} is now ${person.active ? "active" : "inactive"}.`);
  if (!active) {
    console.log(
      "Deactivating does not archive their devices. Use `cloudable offboard start` for that.",
    );
  }
}

export const runPeopleActivateCommand = (argv: ReadonlyArray<string>) => setActive(argv, true);
export const runPeopleDeactivateCommand = (argv: ReadonlyArray<string>) => setActive(argv, false);

function printOffboard(result: OffboardResult): void {
  printFields([
    ["approval", result.approvalId],
    ["status", result.status],
    [
      "devices archived",
      result.devicesOffboarded.length === 0 ? "none" : result.devicesOffboarded.join(", "),
    ],
  ]);
  if (result.deviceFailures.length > 0) {
    console.log("\nfailed partway:");
    printTable(
      ["device", "reason"],
      result.deviceFailures.map((f) => [f.deviceId, f.reason]),
    );
  }
  if (result.status !== "approved") {
    console.log(
      `\nNothing ran yet. Once the approval is decided, run \`cloudable offboard sync ${result.approvalId}\`.`,
    );
  }
}

export async function runOffboardStartCommand(argv: ReadonlyArray<string>): Promise<void> {
  const usage = usageFor("offboard start <email|id> --reason <reason>");
  const args = parseArgs(argv, readSpec({ values: ["reason"] }));
  const target = await personId(required(args, 0, "a person", usage));
  const result = await authenticatedApiRequest<OffboardResult>(
    "/api/v1/offboarding",
    postJson({ personId: target, reason: requiredFlag(args, "reason", usage) }),
  );
  if (args.booleans.has("json")) {
    printJson(result);
    return;
  }
  printOffboard(result);
}

export async function runOffboardSyncCommand(argv: ReadonlyArray<string>): Promise<void> {
  const args = parseArgs(argv, readSpec());
  const approvalId = required(args, 0, "an approval id", usageFor("offboard sync <approvalId>"));
  const result = await authenticatedApiRequest<OffboardResult>(
    `/api/v1/offboarding/${approvalId}/sync`,
    postJson({}),
  );
  if (args.booleans.has("json")) {
    printJson(result);
    return;
  }
  printOffboard(result);
}
