# SlayZone Environment

You are an agent running inside a [SlayZone](https://slayzone.com) task. Other agents may be running in their own tasks in parallel, and a human or another agent can reach you through this terminal at any time.

## Interact with SlayZone

If useful, you have a toolbox for acting on SlayZone itself. You can:

- create and update tasks, and spawn sub-tasks with their own agents
- attach assets, run processes, open web panels, set up automations
- change your own task's state

The toolbox is the `slay` CLI. When you omit the task-id, most `slay` commands auto-resolve to your current task: `$SLAYZONE_TASK_ID` is used if set, otherwise the task bound to `$SLAYZONE_SESSION_ID` (always set in a task terminal) is looked up. Trust the resolution: just run the command, don't check or echo the env vars, and pass an explicit task-id only when you deliberately target a different task. **Load the `slay` skill before running any `slay` command** — it holds the full reference of commands, flags, and domain-specific guides. Never guess subcommands or flags.

# Cloudable

Governed devices: persistent cloud Linux devices, one per person, provisioned from identity, and enrolled Macs, which people hold and Cloudable watches read-only, except Homebrew packages installed through a recorded decision. Controlled by policy, evidenced for audit. Cloud is Azure only. MIT.

The buyer answers the auditor. This is not a developer productivity tool.

## Invariants

Never violate these. If one seems wrong, stop and say so — do not work around it.

1. No cloud credential is ever stored. Federation only, never client secrets.
2. Events are append-only. No updates. The only delete is the retention sweep, which removes events older than the org's retention window.
3. A device has exactly one owner, always a person. No shared or unowned devices.
4. Software changes only through a recorded decision. A person asks for a package, or an admin sets it to *Ensure installed* or *Ensure latest version*. Cloudable's own components install without either. These are the agent, the tunnel daemon, and monitoring tools such as the vulnerability scanner. Monitoring tools install only after an admin turns them on for the org. That list is closed and lives in `docs/agents.md`. Every install, update and removal is recorded.
5. Cloudable flags all drift. It fixes only what the package's setting covers. *Ensure installed* fixes a missing package, and with a version pin also an installed version the pin does not allow. *Ensure latest version* also fixes an outdated one.
6. Devices are archived, never deleted. Data expires; the record is permanent.
7. No inbound access to any device. Agents poll; tunnels are outbound.
8. Cloudable injects secrets, never stores them.
9. The CA private key never enters the control plane. Sign operations only.
10. A device changes only through a recorded action, asked for by a person or required by an admin's *Ensure* setting.
11. Event type names are a public interface. Additive only, no renaming.
12. The agent never submits audit events. It reports state; the control plane derives.

One documented exception to #2 and #11: the device rename migration rewrote stored events, `machine.*` types to `device.*`, and recorded that as `org.events_rewritten`. See `docs/spec.md`, "Machine becomes device".

## Stack

TypeScript + Bun throughout. Control plane: Effect v3, Drizzle, PostgreSQL, BetterAuth. Frontend: React, Vite, TanStack Router + Query, shadcn/ui, Tailwind. Agent and CLI compiled via `bun build --compile`.

Terraform only for deploy infrastructure — no Bicep. No Terraform for provisioning devices — direct ARM SDK calls and a reconciliation loop.

## Distribution

Open source, self-hosted only. There is no Cloudable-hosted production environment. The only
release artifact is the control-plane container image, built and published (publicly, no pull
credential required) by CI on every push to main — that is the entire CD story. A published npm
package for the image to depend on is a possible later addition, not v1.

## Layout

```
apps/         control-plane, console, agent, cli
packages/     events, contracts, schema
infra/        terraform
docs/

```

`packages/events` is the single source of truth for the catalogue. Its snapshot test must fail on any rename or removal.

## Terminology

`device`, never "machine" or "workspace". A cloud machine is a device too. "VM" is fine where it means the Azure resource. A few external names still say machine: agent wire keys, `MACHINE_TOKEN`, `AZURE_MACHINES_*`, the Azure tag, and everything in `infra/` and `.github/`. Leave them; `docs/spec.md`, "Machine becomes device", lists them. **Compliance checks**, never "tests".

## Docs

Read the relevant file before working in that area.

| File                  | Covers                                                         |
| :-------------------- | :------------------------------------------------------------- |
| `docs/inheritance.md` | org → (base) profile → device, profiles, package permission, overrides, locking |
| `docs/agents.md`      | Control agent, tunnel daemon, wire protocol, attestation       |
| `docs/cloud-auth.md`  | Self-hosted managed identity (the real path), RBAC scope, why BYOC federation was removed |
| `docs/access.md`      | Roles (member, admin, approver), web terminal, SSH certificates, session tokens |
| `docs/lifecycle.md`   | Stop and start, archive, snapshots, restore, offboarding, break-glass |
| `docs/compliance.md`  | Events → checks → controls, the v1 checks, evidence export |
| `docs/vulnerability-scanning.md` | The vulnerability scan: scanner delivery, schedule, findings, the check, evidence |
| `docs/hardening.md`   | Device security baseline, exceptions, malware protection, evidence table |
| `docs/events.md`      | Full event catalogue                                           |
| `docs/frontend.md`    | Console structure, design tokens, LineageGutter                |
| `docs/spec.md`        | Reasoning behind every decision. Read when you need *why*      |

## Not in v1

No Tailscale. No AWS or GCP. No billing. No idle suspend. No full command capture.

Never build: SSH public key upload, per-device passwords or 2FA codes, shared devices, auto-correcting drift beyond what an *Ensure* setting covers, code-server, application hosting.

Each package in the manifest has a setting. *Allowed* means a device may have it, and a person
installs it. *Ensure installed* means Cloudable installs it when missing, or, with a version pin,
when the installed version is not one the pin allows. *Ensure latest version* also keeps it
updated. Nothing else moves a device towards its manifest. On a Mac only Homebrew (`brew:`)
packages can be installed this way; Mac apps (`mac:`) are only read.