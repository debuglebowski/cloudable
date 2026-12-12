# Cloudable

Governed devices: persistent cloud Linux devices, one per person, provisioned from identity, and
enrolled Macs, which people hold and Cloudable watches read-only. Controlled by policy, evidenced
for audit. Cloud is Azure only. MIT.

The buyer answers the auditor. This is not a developer productivity tool.

Read `CLAUDE.md` first — it holds the invariants everything else is built against. Read `docs/spec.md`
for the reasoning behind every decision, and the table in `CLAUDE.md` for which other `docs/*.md`
file covers which area.

## Stack

TypeScript + Bun throughout. Control plane: Effect v3, Drizzle, PostgreSQL, BetterAuth. Frontend:
React, Vite, TanStack Router + Query, shadcn/ui, Tailwind. Agent and CLI compiled via
`bun build --compile`.

## Layout

```
apps/         control-plane, console, agent, cli
packages/     events, contracts, schema
infra/        terraform
docs/
```

## Local development

```bash
bun install
docker compose up -d
bun run db:migrate
bun run dev
```

Control plane on `http://localhost:4780`, console on `http://localhost:5180`. See `.env.example`.

## CLI

`cloudable` is the command-line client for a control plane. `cable` is an alias for it — the same
program under a shorter name.

From a checkout:

```bash
bun link --cwd apps/cli          # puts both `cloudable` and `cable` on PATH
export CLOUDABLE_API_URL=https://cloudable.example.com
cloudable login
cloudable devices list
```

`cloudable login` opens your browser to sign in, with a password or your org's SSO, and comes back
with both credentials you need: an API token every command uses, and an SSH certificate in your
ssh-agent. For CI, where there is no browser to sign in with, set `CLOUDABLE_TOKEN` instead.

From a release: take `cloudable-cli-linux-x64` or `-arm64` off the GitHub release, put it on your
PATH as `cloudable`, and symlink the alias next to it.

```bash
chmod +x cloudable-cli-linux-x64
sudo install cloudable-cli-linux-x64 /usr/local/bin/cloudable
sudo ln -s cloudable /usr/local/bin/cable
```

Releases are built for Linux only. On macOS or Windows, use the checkout.

## Macs: the installer package

Besides the `curl … | sudo sh` install, the control plane serves a macOS installer package at
`/install/mac.pkg`, for IT tools (Jamf, Kandji, Intune) or by hand. CI builds it on a macOS runner
with the image (`.github/workflows/rebuild-base-image.yml`). To have it signed and notarized, so
Gatekeeper accepts it, set your own Apple Developer ID secrets on the repository that builds your
image. Without them it is built unsigned, which `sudo installer -pkg` and IT tools still install.
Cloudable's Developer ID is not shared: self-hosters use their own or ship unsigned. Steps and the
exact secret names: `docs/agents.md`, "The installer package".

`cloudable help` lists every command, `cloudable <command> --help` explains one, and
`cloudable version` says which build you are on. `cloudable connect <device>` opens a terminal on a
device; read `docs/access.md` for how that reaches it without any inbound port.
