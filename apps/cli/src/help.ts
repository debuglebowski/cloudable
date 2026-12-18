// ---------------------------------------------------------------------------
// The command registry, and the help text rendered from it.
//
// One registry, so `cloudable`, `cloudable --help`, `cloudable help <cmd>`,
// `cloudable <cmd> --help` and the "unknown command" error all describe the
// same commands and cannot drift apart. `index.ts` routes from this registry
// as well, so anything listed here is a command that actually exists.
//
// Nothing here imports `config.ts`: help has to work before
// CLOUDABLE_API_URL is set, which is exactly when someone is most likely to
// be reading it.
// ---------------------------------------------------------------------------
import { programName } from "./program";

export interface OptionSpec {
  readonly flag: string;
  readonly description: string;
}

export interface CommandSpec {
  readonly name: string;
  /** One line, shown next to the name in a command list. */
  readonly summary: string;
  /** Positional arguments, as they appear in the usage line. */
  readonly args?: string;
  readonly options?: ReadonlyArray<OptionSpec>;
  readonly subcommands?: ReadonlyArray<CommandSpec>;
  /** Paragraphs printed under the usage block. */
  readonly notes?: ReadonlyArray<string>;
}

export const TAGLINE = "cloudable — governed cloud Linux devices, one per person";

/** The package setting flags, shared by `devices packages set` and `org packages set`. */
const ENSURE_OPTIONS: ReadonlyArray<OptionSpec> = [
  { flag: "--ensure <pkg>", description: "Set it to Ensure installed (repeatable)" },
  {
    flag: "--ensure-latest <pkg>",
    description: "Set it to Ensure latest version (repeatable)",
  },
  { flag: "--allow <pkg>", description: "Set it back to Allowed (repeatable)" },
];

const ENSURE_NOTES: ReadonlyArray<string> = [
  "Allowed: a device may have it, and a person installs it. Ensure installed: Cloudable installs it when it is missing. Ensure latest version: Cloudable also updates it when the repository has a newer version.",
  "Setting Ensure needs an approval. The installs it then causes do not. Back to Allowed applies at once.",
  "home: and mac: packages cannot be ensured, nor a brew: package with a version pin. Ensure latest version cannot have a version pin.",
  "In a brew: name the first @ is part of the name (brew:python@3.11). A brew: pin follows a second @ (brew:python@3.11@3.11.9).",
];

export const COMMANDS: ReadonlyArray<CommandSpec> = [
  {
    name: "login",
    summary: "Sign in, and get an SSH certificate into your ssh-agent",
    options: [
      {
        flag: "--os-user <user>",
        description: "Unix user the certificate is valid for (default: cloudable)",
      },
      {
        flag: "--device-scope all|<id>,<id>",
        description: "Devices the certificate may be used on (default: all)",
      },
    ],
    notes: [
      "Opens your browser to sign in with your password or your org's SSO, whichever it is set up for.",
      "One sign-in, two credentials: an API token every other command uses, and an SSH certificate lasting about 8 hours loaded into your running ssh-agent.",
      "The certificate needs SSH_AUTH_SOCK set. Without an agent everything else still works.",
      "No device trusts the CA yet, so `ssh` cannot use the certificate. For a shell today, use `cloudable connect`.",
      "For CI, where there is no browser: set CLOUDABLE_TOKEN instead of running this.",
    ],
  },
  {
    name: "connect",
    summary: "Open a terminal on a device",
    args: "<device>",
    notes: [
      "You arrive as the device's own Unix user, `cloudable`. There is no flag for this — one device, one owner, one user.",
      "Rides the device's outbound tunnel, the same path the console's web terminal uses. No inbound port is involved.",
      "Ctrl-] detaches and ends the session. Every other key goes to the remote shell, Ctrl-C included.",
      "The device must be running and its tunnel daemon connected.",
    ],
  },
  {
    name: "logout",
    summary: "Forget the saved sign-in",
    notes: [
      "Clears the API token. The SSH certificate expires on its own within about 8 hours; `ssh-add -D` drops it now.",
    ],
  },
  {
    name: "whoami",
    summary: "Ask the control plane who you are",
    options: [{ flag: "--local", description: "Read the saved file instead of asking" }],
    notes: ["Without --local this is a live check, so an expired sign-in fails here."],
  },
  {
    name: "devices",
    summary: "Create, inspect and edit devices",
    subcommands: [
      {
        name: "list",
        summary: "List devices with state, region and image",
        options: [
          { flag: "--limit <n>", description: "Rows per page" },
          { flag: "--cursor <cursor>", description: "Continue from a previous page" },
        ],
      },
      { name: "get", summary: "Show one device, with its resolved manifest", args: "<device>" },
      {
        name: "create",
        summary: "Create a device for a person",
        options: [
          { flag: "--owner <email|id>", description: "The one person who owns it (required)" },
          { flag: "--profile <profile>", description: "The profile it links to" },
          { flag: "--provider azure|docker|fake", description: "Where it runs" },
          { flag: "--size <sku>", description: "Size SKU" },
          { flag: "--image <image>", description: "Base image" },
          { flag: "--region <region>", description: "Required for azure, ignored otherwise" },
          { flag: "--name <name>", description: "Defaults to a generated, org-unique name" },
        ],
        notes: [
          "A device has exactly one owner, always a person. Check what this deployment can provision with `cloudable capabilities`.",
          "--provider, --size and --image are required unless the profile sets them. A value the profile sets is a starting value you can change, unless the profile locks it.",
        ],
      },
      {
        name: "compute",
        summary: "How hard a device works, and whether it is throttled",
        args: "<device>",
        options: [{ flag: "--hours <n>", description: "How far back (default a week)" }],
        notes: ["From Azure's own measurements. A B-series size also shows its CPU credits."],
      },
      {
        name: "resize",
        summary: "Ask for a new device size",
        args: "<device>",
        options: [
          { flag: "--size <sku>", description: "e.g. Standard_D4as_v5 (required)" },
          { flag: "--reason <text>", description: "Why, for the approver (required)" },
        ],
        notes: [
          "Waits for a device_resize approval. Then the device stops for a few minutes, gets the new size and starts again. Home and data stay.",
        ],
      },
      {
        name: "set-profile",
        summary: "Move a device to another profile, or off one",
        args: "<device> <profile|none>",
        notes: [
          "Admin only. The move is recorded. The device's settings then resolve through the new profile.",
          "Refused when the profile locks a provider, region, size or image the device does not have. Those are fixed when a device is created.",
        ],
      },
      { name: "restart", summary: "Reboot a running device", args: "<device>" },
      {
        name: "stop",
        summary: "Stop a device to save money",
        args: "<device>",
        notes: [
          "The owner or an admin. No approval. Open sessions end. Nothing on the device is lost.",
          "A stopped device costs no compute. Its disks stay. Start it again at any time.",
        ],
      },
      {
        name: "start",
        summary: "Start a stopped device",
        args: "<device>",
        notes: ["It comes back exactly as it was. Takes a few minutes on Azure."],
      },
      {
        name: "upgrade",
        summary: "Move a device to a new image",
        args: "<device>",
        options: [
          { flag: "--image <image>", description: "Image to upgrade to (required)" },
          {
            flag: "--snapshot <scope>",
            description: "full (both disks, default) or shallow (your files only)",
          },
        ],
        notes: [
          "Snapshots first, then applies, then verifies.",
          "There is no automatic rollback yet: a failed verify leaves the device on the new image, flagged for manual attention.",
        ],
      },
      {
        name: "archive",
        summary: "Snapshot a device and archive it",
        args: "<device>",
        options: [{ flag: "--approval <id>", description: "An approval already granted for this" }],
        notes: [
          "Devices are archived, never deleted. The data expires; the record is permanent.",
          "A Mac has no snapshot. Archiving it revokes its credentials so its agent stops.",
        ],
      },
      {
        name: "vulnerabilities",
        summary: "A device's known vulnerabilities and its last scan",
        args: "<device>",
        options: [
          { flag: "--all", description: "List every open finding (default: the first 25)" },
        ],
        notes: [
          "Finds known vulnerabilities in operating system packages only. No findings does not mean a device is secure.",
          "A Mac: Homebrew formulae only, with the owner's own brew vulns. Apps and casks are not scanned; macOS updates are the OS patched check's.",
          "A stopped device cannot be scanned. It scans after its next boot, and its last results stay here.",
        ],
      },
      {
        name: "scan",
        summary: "Ask a device, a cloud device or a Mac, to run its vulnerability scan now",
        args: "<device>",
        options: [
          {
            flag: "--wait",
            description:
              "Wait until the scan is reported, then show the results (up to 30 minutes)",
          },
        ],
        notes: [
          "The owner or an admin. Scanning must be on for the org, and the device running. The request is recorded.",
          "The device starts the scan on its next check-in. Asking again while one is pending changes nothing. The scheduled scan still runs as planned.",
          "A request no scan answers within 24 hours expires. An older agent does not scan on request.",
        ],
      },
      {
        name: "packages",
        summary: "The device layer of the package manifest",
        subcommands: [
          {
            name: "list",
            summary: "Show the resolved manifest and where each entry came from",
            args: "<device>",
          },
          {
            name: "set",
            summary: "Declare, lock, exclude or drop packages for one device",
            args: "<device>",
            options: [
              { flag: "--add <pkg>[@<ver>]", description: "Declare a package (repeatable)" },
              { flag: "--lock <pkg>[@<ver>]", description: "Declare it locked (repeatable)" },
              { flag: "--remove <pkg>", description: "Drop this device's entry (repeatable)" },
              { flag: "--exclude <pkg>", description: "Keep an org package off this device" },
              { flag: "--include <pkg>", description: "Undo an exclusion (repeatable)" },
              ...ENSURE_OPTIONS,
            ],
            notes: [
              "Edits desired state only.",
              '--remove falls back to the org entry; --exclude overrides it with "not here".',
              ...ENSURE_NOTES,
              "Every edit is recorded. See it under the device's manifest history.",
            ],
          },
        ],
      },
      {
        name: "add-mac",
        summary: "Add a Mac and print the commands that install its agent",
        options: [
          { flag: "--owner <email|id>", description: "Whose Mac it is (default: you)" },
          { flag: "--name <name>", description: "Device name (default: a generated one)" },
        ],
        notes: [
          "You can add a Mac for yourself. An admin can add one for anyone. Recorded.",
          "Apple Silicon only. The agent reads the Mac's security settings and changes nothing.",
          "The command holds a single-use token that works for 7 days. It is printed once.",
          "Two ways: the install script, or the installer package and then `agent enroll`.",
        ],
      },
      {
        name: "report-lost",
        summary: "Report a Mac lost and cut off its access",
        args: "<device>",
        notes: [
          "The owner or an admin. Recorded.",
          "Revokes the Mac's credentials and unused enroll tokens. Signs the owner out",
          "everywhere, revokes their SSH certificates and ends their live sessions.",
        ],
      },
      {
        name: "mark-found",
        summary: "Mark a lost Mac found",
        args: "<device>",
        notes: [
          "The owner or an admin. Recorded. Restores nothing.",
          "Its agent checks in again only after a new enroll token is run on the Mac.",
        ],
      },
      {
        name: "enroll-tokens",
        summary: "Single-use keys that let a device prove who it is",
        subcommands: [
          {
            name: "create",
            summary: "Create an enroll token and print the command to run on the device",
            args: "<device>",
            notes: [
              "The owner or an admin. Recorded. The token is printed once and never again.",
              "It works once, for 7 days. The device swaps it for its own credential.",
            ],
          },
          {
            name: "list",
            summary: "List a device's enroll tokens, never the keys",
            args: "<device>",
          },
          {
            name: "revoke",
            summary: "Cancel an unused enroll token",
            args: "<device> <token-id>",
            notes: [
              "Recorded. A used or expired token cannot be revoked; it already does nothing.",
            ],
          },
        ],
      },
      {
        name: "credentials",
        summary: "The credential a device attests with after it enrolled",
        subcommands: [
          {
            name: "list",
            summary: "List a device's credentials, never the secrets",
            args: "<device>",
          },
          {
            name: "revoke",
            summary: "Revoke a device credential",
            args: "<device> <credential-id>",
            notes: [
              "Recorded. The device's next attest fails; its current session ends within 15 minutes.",
              "To let it back in, create a new enroll token and run its command on the device.",
            ],
          },
        ],
      },
    ],
    notes: ["Every command takes a device name or a device id."],
  },
  {
    name: "profiles",
    summary: "Named sets of settings devices link to",
    subcommands: [
      { name: "list", summary: "List profiles with their device counts" },
      { name: "get", summary: "Show a profile's fields, settings and packages", args: "<profile>" },
      {
        name: "create",
        summary: "Create a profile",
        options: [
          { flag: "--name <name>", description: "Unique in the org (required)" },
          {
            flag: "--extends <profile>",
            description: "Take its settings, packages and fields unless set here",
          },
          { flag: "--description <text>", description: "What it is for" },
          { flag: "--provider azure|docker|fake", description: "Where new devices run" },
          { flag: "--region <region>", description: "Where new devices run" },
          { flag: "--size <sku>", description: "The size new devices start with" },
          { flag: "--image <image>", description: "The image new devices start from" },
          {
            flag: "--lock provider|region|size|image",
            description: "Make that field the same on every device on it. Repeatable",
          },
        ],
        notes: [
          "All optional but the name. The create form asks for what the profile leaves out.",
          "An unlocked field is a starting value: a device may differ, and it can change any time.",
          "Set its other settings with `cloudable config set <key> <value> --profile <profile>`.",
        ],
      },
      {
        name: "update",
        summary: "Change a profile's name, description, creation fields or their locks",
        args: "<profile>",
        options: [
          { flag: "--name <name>", description: "New name" },
          { flag: "--description <text>|none", description: "New description" },
          { flag: "--provider <p>|none", description: "Where new devices run" },
          { flag: "--region <r>|none", description: "Where new devices run" },
          { flag: "--size <sku>|none", description: "The size new devices start with" },
          { flag: "--image <image>|none", description: "The image new devices start from" },
          {
            flag: "--lock <field>",
            description: "Lock provider, region, size or image. Repeatable",
          },
          { flag: "--unlock <field>", description: "Make it a starting value again. Repeatable" },
        ],
        notes: [
          "Existing devices never change. A locked field must match every device on the profile.",
        ],
      },
      {
        name: "set-base",
        summary: "Make a profile extend another, or none",
        args: "<profile> <base|none>",
        notes: [
          "The chain becomes org, then the base, then the profile, then the device.",
          "One level only. A base cannot extend another, and a profile others extend cannot get a base.",
          "Refused while the profile sets something the base locks. Admin only, and recorded.",
        ],
      },
      {
        name: "archive",
        summary: "Archive a profile",
        args: "<profile>",
        notes: [
          "No new device can use it. Devices already on it keep its settings.",
          "Refused while other profiles extend it.",
          "Profiles are archived, never deleted.",
        ],
      },
      {
        name: "packages",
        summary: "The profile layer of the package manifest",
        subcommands: [
          {
            name: "set",
            summary: "Declare, lock, ensure or drop packages for a profile",
            args: "<profile>",
            options: [
              { flag: "--add <pkg>[@<ver>]", description: "Declare a package (repeatable)" },
              { flag: "--lock <pkg>[@<ver>]", description: "Declare it locked (repeatable)" },
              { flag: "--remove <pkg>", description: "Drop the profile entry (repeatable)" },
              ...ENSURE_OPTIONS,
            ],
            notes: [...ENSURE_NOTES, "Every edit is recorded."],
          },
        ],
      },
    ],
    notes: [
      "The chain is org, then profile, then device. A profile may extend one base profile, which sits between the org and the profile. The lowest level that sets something wins, unless a level above locks it.",
      "Changing a profile needs an admin.",
    ],
  },
  {
    name: "sessions",
    summary: "Open terminal and SSH sessions",
    subcommands: [
      { name: "list", summary: "List sessions that are still open" },
      { name: "end", summary: "End a session now", args: "<sessionId>" },
    ],
  },
  {
    name: "certs",
    summary: "Live SSH certificates",
    subcommands: [
      { name: "list", summary: "Who holds a certificate, for what, expiring when" },
      {
        name: "revoke",
        summary: "Mark a certificate revoked",
        args: "<certificateId>",
        options: [{ flag: "--reason <reason>", description: "Why (required)" }],
        notes: [
          "sshd is not told. The certificate's own 8 hour lifetime is what actually stops it.",
        ],
      },
    ],
  },
  {
    name: "elevation",
    summary: "Ask for access to a device you do not own",
    subcommands: [
      {
        name: "request",
        summary: "Request elevated access",
        options: [
          { flag: "--device <device>", description: "The device (required)" },
          { flag: "--level file_recovery|shell", description: "How much access (required)" },
          { flag: "--reason <reason>", description: "Why (required)" },
        ],
      },
      { name: "list", summary: "List elevations in your org" },
      { name: "get", summary: "Show one elevation", args: "<id>" },
      {
        name: "sync",
        summary: "Pick up an approval decision",
        args: "<id>",
        notes: ["Deciding an approval does not grant the elevation by itself. This finishes it."],
      },
      { name: "expire", summary: "Give access back now", args: "<id>" },
    ],
  },
  {
    name: "snapshots",
    summary: "Snapshots left by archived and upgraded devices",
    subcommands: [
      {
        name: "list",
        summary: "List snapshots with retention and legal hold",
        options: [
          { flag: "--limit <n>", description: "Rows per page" },
          { flag: "--cursor <cursor>", description: "Continue from a previous page" },
        ],
      },
      { name: "get", summary: "Show one snapshot", args: "<snapshotId>" },
      { name: "cost", summary: "Estimate what a snapshot costs to keep", args: "<snapshotId>" },
      {
        name: "take",
        summary: "Take a snapshot of a device now",
        args: "<device>",
        options: [
          {
            flag: "--scope shallow|full",
            description: "shallow (default) copies the persistent volume; full adds the OS disk",
          },
        ],
        notes: ["The device keeps running, so the copy is crash-consistent."],
      },
      {
        name: "ls",
        summary: "List files inside a snapshot",
        args: "<snapshotId> [path]",
        notes: [
          "Read-only, and the persistent disk only — the volume mounted at /home. Defaults to the device's home directory.",
          "You must own the device, or hold a granted elevation on it.",
        ],
      },
      {
        name: "cat",
        summary: "Print a file from inside a snapshot",
        args: "<snapshotId> <path>",
        notes: [
          "Writes raw bytes to stdout, so it pipes. Refuses a binary file or one over 1 MiB — use `get-file` for those.",
        ],
      },
      {
        name: "get-file",
        summary: "Recover a file out of a snapshot",
        args: "<snapshotId> <path>",
        options: [
          { flag: "--out <file>", description: "Where to write it (default: the file's own name)" },
        ],
      },
      {
        name: "restore",
        summary: "Restore a snapshot into a new device, or onto an existing one",
        args: "<snapshotId>",
        options: [
          { flag: "--mode data", description: "What to restore (required)" },
          {
            flag: "--new-device",
            description: "Restore into a new device, leaving everything existing alone",
          },
          { flag: "--owner <person>", description: "Who owns the new device (required with it)" },
          { flag: "--name <name>", description: "Name for the new device (optional)" },
          { flag: "--target <device>", description: "Or: an existing device to restore onto" },
          {
            flag: "--confirm-destroys-data",
            description: "Required when that device still has data to lose",
          },
          { flag: "--reason <reason>", description: "Why (required)" },
        ],
        notes: [
          "Pass exactly one of --new-device or --target.",
          "Restoring into a new device is the non-destructive option, and the only way to restore a running device's snapshot without overwriting it.",
          "Only --mode data works. config and full are refused: nothing captures configuration, and secret bindings do not exist.",
          "Approval gated. It may come back pending; `restore-sync` finishes it.",
        ],
      },
      {
        name: "restore-sync",
        summary: "Resume a restore once its approval is decided",
        args: "<approvalId>",
      },
      {
        name: "legal-hold",
        summary: "Stop retention expiring a snapshot",
        subcommands: [
          {
            name: "set",
            summary: "Put a snapshot on legal hold",
            args: "<snapshotId>",
            options: [{ flag: "--reason <reason>", description: "Why (required)" }],
          },
          { name: "clear", summary: "Release a legal hold", args: "<snapshotId>" },
        ],
      },
    ],
  },
  {
    name: "people",
    summary: "The people who can own devices",
    subcommands: [
      { name: "list", summary: "List people, with role and source" },
      {
        name: "create",
        summary: "Add a person",
        options: [
          { flag: "--email <email>", description: "Their address (required)" },
          { flag: "--role <role>", description: "Their role (required)" },
        ],
      },
      {
        name: "update",
        summary: "Change a person's email, role or approver flag",
        args: "<email|id>",
        options: [
          { flag: "--email <email>", description: "New address. Signs them out everywhere" },
          { flag: "--role <role>", description: "New role" },
          { flag: "--approver yes|no", description: "Whether they decide approval requests" },
        ],
        notes: [
          "Admin only.",
          "A person synced from Entra (source scim): their email is the identity provider's. Role and approver stay yours.",
        ],
      },
      {
        name: "activate",
        summary: "Let a person sign in again",
        args: "<email|id>",
        notes: ["Refused for a person synced from Entra: enable them there."],
      },
      {
        name: "deactivate",
        summary: "Stop a person signing in, and sign them out everywhere",
        args: "<email|id>",
        notes: [
          "Ends their console sessions, CLI tokens, SSH certificates and live sessions. Recorded.",
          "Leaves their devices alone. `cloudable offboard start` archives those.",
          "Refused for a person synced from Entra: disable them there.",
        ],
      },
    ],
  },
  {
    name: "offboard",
    summary: "Archive everything a leaver owns",
    subcommands: [
      {
        name: "start",
        summary: "Start offboarding a person",
        args: "<email|id>",
        options: [{ flag: "--reason <reason>", description: "Why (required)" }],
        notes: ["Stops, unowns and archives every device they own. Approval gated."],
      },
      {
        name: "sync",
        summary: "Resume offboarding once its approval is decided",
        args: "<approvalId>",
      },
    ],
  },
  {
    name: "approvals",
    summary: "The gate in front of privileged actions",
    subcommands: [
      {
        name: "list",
        summary: "List approvals",
        options: [
          { flag: "--status pending|approved|rejected|expired", description: "Filter by status" },
          { flag: "--limit <n>", description: "Rows per page" },
          { flag: "--cursor <cursor>", description: "Continue from a previous page" },
        ],
      },
      { name: "get", summary: "Show one approval", args: "<id>" },
      {
        name: "decide",
        summary: "Approve or reject",
        args: "<id>",
        options: [
          { flag: "--approve", description: "Approve it" },
          { flag: "--deny", description: "Reject it" },
          { flag: "--reason <reason>", description: "Why" },
        ],
        notes: ["Dual mode needs two different people. Your decision counts once."],
      },
      {
        name: "create",
        summary: "Raise an approval yourself",
        options: [
          {
            flag: "--action snapshot_restore|break_glass|admin_access|offboarding",
            description: "What it is for (required)",
          },
          { flag: "--reason <reason>", description: "Why (required)" },
          { flag: "--device <device>", description: "Device it concerns" },
        ],
      },
    ],
  },
  {
    name: "org",
    summary: "Org-wide settings, vulnerability scanning and the org package manifest",
    subcommands: [
      { name: "get", summary: "Show settings, logging tier and retention" },
      {
        name: "vulnerability-scan",
        summary: "Show vulnerability scanning: settings and where every device stands",
        notes: [
          "Finds known vulnerabilities in operating system packages only. No findings does not mean a device is secure.",
          "Change it with `cloudable org update --vulnerability-scan on|off` and the scan flags.",
        ],
      },
      {
        name: "update",
        summary: "Change org settings",
        options: [
          { flag: "--name <name>", description: "Organisation name" },
          { flag: "--logging-tier 1|2", description: "Default logging tier" },
          { flag: "--retention-days <n>", description: "Snapshot data retention in days" },
          {
            flag: "--event-retention-days <n>",
            description: "Event retention in days (default 365, minimum 90)",
          },
          {
            flag: "--retention-location customer|cloudable_sweden_central",
            description: "Where snapshots live",
          },
          {
            flag: "--ensure-retry-hours <n>",
            description:
              "Hours before a failed Ensure install is tried again (1 to 720, default 24)",
          },
          {
            flag: "--nix-snapshot <commit>|none",
            description:
              "The nixpkgs commit nix: packages install from (full 40-character commit). none clears it",
          },
          {
            flag: "--approval-mode <action>=<mode>",
            description:
              "none|single|dual per action (repeatable). Asks for the change; an approver signs off",
          },
          { flag: "--reason <text>", description: "Why, for the approver (with --approval-mode)" },
          {
            flag: "--vulnerability-scan on|off",
            description: "Scan every device in the org for known vulnerabilities",
          },
          {
            flag: "--scan-days sun,wed",
            description: "Which UTC days devices scan (any of sun to sat; default sun)",
          },
          { flag: "--scan-time 02:00", description: "When devices start scanning, in UTC" },
          {
            flag: "--remediation-critical <days>",
            description: "Days a fixable Critical may stay open before the check fails (default 7)",
          },
          {
            flag: "--remediation-high <days>",
            description: "Days a fixable High may stay open before the check fails (default 30)",
          },
          {
            flag: "--scan-scope os|os_and_tools",
            description:
              "What a scan looks at: OS packages, or those and npm, pipx, cargo and Nix tools",
          },
          {
            flag: "--vuln-db-repository <registry/path>|none",
            description:
              "Your own mirror of the vulnerability database, or none for the public ones",
          },
        ],
        notes: [
          "Changing vulnerability scanning needs an admin: a person whose role is owner or admin.",
          "Turning scanning on installs the scanner on every device in the org. The change is recorded.",
          "Each device starts at a random moment within 2 hours after the scan time. A device that was off scans after its next boot.",
          "The mirror must allow anonymous pulls. Cloudable stores no credentials.",
        ],
      },
      {
        name: "repos",
        summary: "Apt repositories beyond Ubuntu's own that devices may install from",
        subcommands: [
          { name: "list", summary: "Show approved and removed repositories" },
          {
            name: "add",
            summary: "Ask to add a repository",
            options: [
              { flag: "--name <name>", description: "e.g. NodeSource (required)" },
              { flag: "--url <https-url>", description: "The repository URL (required)" },
              { flag: "--suite <suite>", description: "e.g. nodistro (required)" },
              { flag: "--components <c1,c2>", description: "Defaults to main" },
              { flag: "--key-file <path|->", description: "ASCII-armored signing key (required)" },
              { flag: "--reason <text>", description: "Why, for the approver (required)" },
            ],
            notes: [
              "Nothing changes until an approver signs it off. The key's fingerprint is shown so it can be checked against the vendor's.",
              "A repository installs nothing by itself. Add its packages with `cloudable org packages set`.",
            ],
          },
          {
            name: "remove",
            summary: "Ask to remove a repository",
            args: "<name|id>",
            options: [{ flag: "--reason <text>", description: "Why (required)" }],
            notes: ["Packages installed from it stay installed."],
          },
        ],
      },
      {
        name: "packages",
        summary: "The org layer every device inherits",
        subcommands: [
          { name: "list", summary: "Show the org manifest" },
          {
            name: "set",
            summary: "Declare, lock, ensure or drop packages for the whole org",
            options: [
              { flag: "--add <pkg>[@<ver>]", description: "Declare a package (repeatable)" },
              { flag: "--lock <pkg>[@<ver>]", description: "Declare it locked (repeatable)" },
              { flag: "--remove <pkg>", description: "Drop the org entry (repeatable)" },
              ...ENSURE_OPTIONS,
            ],
            notes: [...ENSURE_NOTES, "Every edit is recorded."],
          },
        ],
      },
    ],
  },
  {
    name: "config",
    summary: "Desired state, one setting or a whole file",
    subcommands: [
      {
        name: "set",
        summary: "Set one setting at org, profile or device scope",
        args: "<key> <value>",
        options: [
          { flag: "--device <device>", description: "Set it on one device instead of the org" },
          { flag: "--profile <profile>", description: "Set it on a profile instead of the org" },
          { flag: "--locked", description: "Stop lower scopes overriding it" },
        ],
        notes: ["Values are read as JSON when they look like it, otherwise as text."],
      },
      {
        name: "import",
        summary: "Apply a desired-state file",
        args: "<file|->",
        options: [
          { flag: "--correlation-id <id>", description: "Tie the changes together in the log" },
        ],
        notes: [
          'Takes an array of entries or a `{"entries": [...]}` document. `-` reads stdin.',
          "Same path as the console's own edits, so the events are the same.",
        ],
      },
    ],
    notes: ["Both write desired state only. Nothing here touches a live device."],
  },
  {
    name: "catalog",
    summary: "Provider regions, images and sizes",
    subcommands: [
      {
        name: "list",
        summary: "List catalog entries",
        args: "region|image|sku",
        options: [{ flag: "--provider azure", description: "Provider (default: azure)" }],
      },
      { name: "sync", summary: "Re-read the catalog from Azure", args: "regions|sizes" },
    ],
  },
  {
    name: "capabilities",
    summary: "What this deployment can actually provision",
  },
  {
    name: "compliance",
    summary: "Checks, findings and control coverage",
    subcommands: [
      { name: "checks", summary: "The control map: what each control is evidenced by" },
      {
        name: "findings",
        summary: "Per-check findings, newest first",
        options: [{ flag: "--csv", description: "The export CSV instead of a table" }],
        notes: ["Exits non-zero when a check is failing, so CI can gate on it."],
      },
      {
        name: "override",
        summary: "Record a control as met, or clear that",
        args: "<controlId>",
        options: [
          {
            flag: "--status implemented|manual_action_required|not_covered",
            description: "What to report",
          },
          { flag: "--clear", description: "Go back to the computed status" },
        ],
      },
    ],
  },
  {
    name: "export",
    summary: "Evidence as CSV",
    subcommands: [
      {
        name: "asset-inventory",
        summary: "Every device, owner and state",
        options: [{ flag: "--output <path>", description: "Write a file instead of stdout" }],
      },
      {
        name: "findings",
        summary: "Every finding, with age",
        options: [{ flag: "--output <path>", description: "Write a file instead of stdout" }],
      },
      {
        name: "vulnerabilities",
        summary: "Every vulnerability found on every device, open and resolved",
        options: [{ flag: "--output <path>", description: "Write a file instead of stdout" }],
      },
    ],
  },
  {
    name: "events",
    summary: "The append-only log, newest first",
    options: [
      { flag: "--limit <n>", description: "Rows per page (default: 50)" },
      { flag: "--cursor <cursor>", description: "Continue from a previous page" },
    ],
    notes: ["Events are never updated or deleted. Retention expires them; nothing edits them."],
  },
  {
    name: "integrations",
    summary: "Identity provider and clouds",
    subcommands: [
      { name: "list", summary: "What this org has connected" },
      {
        name: "connect",
        summary: "Connect an integration",
        options: [
          { flag: "--kind idp|cloud", description: "What kind (required)" },
          {
            flag: "--identifier <identifier>",
            description: "Tenant or subscription (required)",
          },
          { flag: "--provider azure|docker|fake", description: "Required for kind cloud" },
          { flag: "--config <json>", description: "Non-secret configuration" },
        ],
        notes: [
          "No credential is ever stored. Federation only.",
          "Secret stores are not available yet.",
        ],
      },
      { name: "disconnect", summary: "Disconnect an integration", args: "<id>" },
    ],
  },
  {
    name: "scim",
    summary: "Provisioning from Microsoft Entra ID",
    subcommands: [
      {
        name: "token",
        summary: "The token Entra uses to provision people",
        subcommands: [
          { name: "list", summary: "The Tenant URL and every token, never the tokens themselves" },
          {
            name: "create",
            summary: "Create a token for Entra",
            notes: [
              "Admins only. Recorded. The token is printed once and never again.",
              "Paste it into Entra as the Secret Token. It is not a cloud credential.",
            ],
          },
          {
            name: "revoke",
            summary: "Stop a token working",
            args: "<token-id>",
            notes: ["Recorded. Entra's provisioning fails until it has a new token."],
          },
        ],
      },
    ],
    notes: ['See docs/access.md, "SCIM provisioning", for the Entra setup.'],
  },
  {
    name: "notifications",
    summary: "What you were told about your devices",
    subcommands: [
      {
        name: "list",
        summary: "List notifications",
        options: [{ flag: "--unread", description: "Only the unread ones" }],
      },
      { name: "read", summary: "Mark everything read" },
    ],
  },
  {
    name: "health",
    summary: "Check the control plane is up",
    notes: ["The only command that needs no session."],
  },
  {
    name: "version",
    summary: "Show the version, commit and runtime",
    notes: [
      "Also `--version` or `-v`. Reports the build it was compiled from, so a bug report can name one.",
    ],
  },
  {
    name: "help",
    summary: "Show help for a command",
    args: "[<command>] [<subcommand>]",
  },
];

const ENVIRONMENT: ReadonlyArray<OptionSpec> = [
  {
    flag: "CLOUDABLE_API_URL",
    description: "Control plane base URL. Required by every command that talks to the API.",
  },
];

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

/** `--version`/`-v` at the root, the same shape as the help flags. */
export function isVersionFlag(arg: string | undefined): boolean {
  return arg === "--version" || arg === "-v";
}

/**
 * Help asked for after a command path: the flags, plus a bare `help`, so
 * `cloudable devices help` works too. Not used at the root, where `help` is
 * the command itself.
 */
export function wantsHelp(arg: string | undefined): boolean {
  return isHelpFlag(arg) || arg === "help";
}

export interface Resolved {
  /** Matched commands, outermost first. Empty when the first token is not a command. */
  readonly chain: ReadonlyArray<CommandSpec>;
  /** Tokens left over once the command path was consumed. */
  readonly rest: ReadonlyArray<string>;
}

/** Walks argv as far as it keeps naming commands and subcommands. */
export function resolve(argv: ReadonlyArray<string>): Resolved {
  const chain: CommandSpec[] = [];
  let candidates: ReadonlyArray<CommandSpec> | undefined = COMMANDS;
  let i = 0;
  while (candidates && i < argv.length) {
    const match: CommandSpec | undefined = candidates.find((c) => c.name === argv[i]);
    if (!match) break;
    chain.push(match);
    candidates = match.subcommands;
    i++;
  }
  return { chain, rest: argv.slice(i) };
}

export function commandPath(chain: ReadonlyArray<CommandSpec>): string {
  return [programName(), ...chain.map((c) => c.name)].join(" ");
}

function columns(rows: ReadonlyArray<OptionSpec>): string[] {
  const width = Math.max(...rows.map((r) => r.flag.length));
  return rows.map((r) => `  ${r.flag.padEnd(width)}   ${r.description}`);
}

/** A `name  summary` list. Arguments are shown for subcommand lists, not for the top-level index. */
function commandColumns(commands: ReadonlyArray<CommandSpec>, withArgs: boolean): string[] {
  return columns(
    commands.map((c) => ({
      flag: withArgs && c.args ? `${c.name} ${c.args}` : c.name,
      description: c.summary,
    })),
  );
}

export function renderRootHelp(): string {
  const lines = [
    TAGLINE,
    "",
    `usage: ${programName()} <command> [subcommand] [options]`,
    "",
    "commands:",
    ...commandColumns(COMMANDS, false),
    "",
    "environment:",
    ...columns(ENVIRONMENT),
    "",
    "Most read commands take --json. Failures exit 2 usage, 3 not signed in, 4 denied, 5 not found, 6 refused, 7 server, 8 unreachable.",
    "",
    `Run \`${programName()} <command> --help\` for its subcommands and options.`,
  ];
  return lines.join("\n");
}

export function renderCommandHelp(chain: ReadonlyArray<CommandSpec>): string {
  if (chain.length === 0) return renderRootHelp();
  const command = chain[chain.length - 1];
  if (!command) return renderRootHelp();
  const path = commandPath(chain);

  const usage = [path];
  if (command.subcommands) usage.push("<subcommand>");
  if (command.args) usage.push(command.args);
  for (const option of command.options ?? []) usage.push(`[${option.flag}]`);

  const lines = [`${path} — ${command.summary}`, "", `usage: ${usage.join(" ")}`];

  if (command.subcommands) {
    lines.push("", "subcommands:", ...commandColumns(command.subcommands, true));
  }
  if (command.options) {
    lines.push("", "options:", ...columns(command.options));
  }
  for (const note of command.notes ?? []) {
    lines.push("", note);
  }
  if (command.subcommands) {
    lines.push("", `Run \`${path} <subcommand> --help\` for details.`);
  }
  return lines.join("\n");
}

/** Levenshtein distance, used only to offer a "did you mean" on a typo. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current.push(
        Math.min((current[j - 1] ?? 0) + 1, (previous[j] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? Math.max(a.length, b.length);
}

export function suggest(input: string, candidates: ReadonlyArray<CommandSpec>): string | undefined {
  let best: { name: string; score: number } | undefined;
  for (const candidate of candidates) {
    const score = candidate.name.startsWith(input) ? 0 : distance(input, candidate.name);
    if (score <= 3 && (!best || score < best.score)) best = { name: candidate.name, score };
  }
  return best?.name;
}

/**
 * The message for a word that is not a command. Thrown, so `main`'s handler
 * prints it to stderr and exits non-zero — an unknown command is a failure,
 * not output.
 */
export function unknownCommandMessage(
  input: string,
  chain: ReadonlyArray<CommandSpec>,
  candidates: ReadonlyArray<CommandSpec>,
): string {
  const what = chain.length === 0 ? "command" : "subcommand";
  const prefix = chain.length === 0 ? programName() : commandPath(chain);
  const guess = suggest(input, candidates);
  const lines = [`unknown ${what} '${input}' for \`${prefix}\``];
  if (guess) lines.push("", `did you mean '${guess}'?`);
  lines.push(
    "",
    `${what}s:`,
    ...commandColumns(candidates, false),
    "",
    `Run \`${prefix} --help\` for more.`,
  );
  return lines.join("\n");
}
