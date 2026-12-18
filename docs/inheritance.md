# Inheritance: org → base profile → profile → device

Policy inheritance and the package manifest. See `apps/control-plane/src/domain/device/*`,
`apps/control-plane/src/domain/profile/*`, and
`packages/schema/src/tables/{setting,device-package,profile}.ts`.

## The chain

Every setting and every package manifest entry lives at one of three **scopes**:

```
org  →  profile  →  device
```

A profile may extend one **base profile** (see Base profiles below). For a device on such a
profile the chain has four levels:

```
org  →  base profile  →  profile  →  device
```

A base profile's rows are ordinary profile rows (`scopeType: "profile"`). What makes them the
base is only that the device's profile names it in `profiles.baseProfileId`.

The chain is the same for every device. A Mac resolves org → base profile → profile → device like
a cloud device, and can be put on a profile. Only its package manifest is filtered (see "Macs"
under Allowlist detection).

**Lowest level wins.** A device-level row overrides a profile-level row, which overrides its
base's row, which overrides an org-level row. There is no partial merge within one setting or one
package entry — resolution picks exactly one row per key, from the lowest scope that has one. A
**lock** on a row stops any scope below it from overriding it (see Locking below).

## Profiles

A profile is a named set of settings and packages that devices link to. It replaced the old
placeholder name "template": a template sounds like something copied once, and a profile is not
copied. Edit a profile and every device on it follows, unless that device overrides the setting.

- A device has zero or one profile (`devices.profileId`). An admin picks it when creating the
  device, and can move the device later (`PUT /api/v1/devices/:id/profile`). Each move is
  recorded as `device.profile_assigned`. A move is refused for an archived device, and when the
  new profile locks a provider, region, size or image the device does not have.
- A profile's settings are `setting_values` rows with `scopeType: "profile"`, written through
  `PATCH /api/v1/config/settings`. A profile may set only the keys in `PROFILE_SETTING_KEYS`
  (`domain/profile/setting-keys.ts`): logging tier, access methods and the elevation length.
  Everything else is org-wide: event retention, approval modes, vulnerability scanning, the Nix
  snapshot, the Ensure retry wait, malware protection, and the admin access policy.
  `device.persistentPaths` is left out because nothing acts on it yet.
- `clear: true` on that endpoint deletes a profile's own value, so its devices take the org's
  again. It is recorded as `profile.setting_changed` with `current: null`.
- A profile's packages are `device_packages` rows with `scopeType: "profile"`, written through
  `PATCH /api/v1/profiles/:id/packages` (`updateOrgPackages` with a `profileId`). Moving one to
  an Ensure setting needs the same `package_ensure` approval as on the org. Moving a device onto
  a profile installs that profile's Ensure packages with no new approval: they were approved when
  they were set.
- **Creation fields.** A profile may set a provider, region, size and image. All are optional.
  They are cloud facts (`cloud_devices`), so they apply to cloud devices only; a laptop on the
  profile has none of them to clash with a lock.
  They are used only when a device is created. The create form asks for what the profile leaves
  blank. Each field the profile sets is either a starting value or locked
  (`providerLocked`, `regionLocked`, `sizeLocked`, `imageLocked` on `profiles`):
  - **Starting value** (unlocked, the default). The create form fills it in, and the person may
    change it. The device may later be resized away from it. The admin may change it at any
    time, even while devices use the profile.
  - **Locked.** Every device on the profile has this value. The create form shows it and
    refuses another. Resize refuses another size (`size_fixed_by_profile`). A move onto the
    profile is refused for a device that has another value.

  A lock needs a value: locking an empty field is refused, and clearing a value also unlocks it.
  A locked field must match every device on the profile that is not archived. So it cannot
  change while one uses the profile, and an edit that locks a field some device differs from is
  refused (`profile_in_use`). Unlock it first, or move those devices.

  Editing a creation field never changes a device that already exists (invariant 10). A profile
  edit must never resize or move a live device. Profiles made before 2026-11 had no lock flag,
  and every field they set was fixed, so migration `0036` locked each one.
- Profiles are archived, never deleted (`POST /api/v1/profiles/:id/archive`). No new device can
  use an archived profile. Devices already on it keep reading their settings from it.
- Restoring an archived device into a new one keeps its profile while that profile is usable and
  still fits the device's fields. Otherwise the new device starts on none.
- Profiles are archived, never deleted. A profile that other profiles extend, and that are not
  archived, cannot be archived (`profile_is_base`). Change their base first.
- Only admins create, edit, archive, move or set a base. Anyone in the org may read a profile.
- Events: `profile.created`, `profile.updated`, `profile.setting_changed`, `profile.archived`,
  `profile.base_changed`, `device.profile_assigned`. `device.created` carries `profileId`.

### Base profiles

A profile may extend one other profile, its **base** (`profiles.baseProfileId`). Use it for a
shared starting point: a "Developers" base, and "Frontend" and "Data" profiles that extend it and
add their own packages.

- **What it inherits.** Settings, packages and creation fields. The profile's own value wins over
  the base's. What the profile does not set comes from the base, then from the org.
- **Locks.** A base lock binds the profiles that extend it and their devices. They cannot
  override it. For creation fields, a field the base locks is the base's value for the profile and
  every device on it; the profile cannot set another.
- **One level only.** A base has no base of its own. A profile that other profiles extend cannot
  get a base. A profile cannot extend itself. The base must be in the same org and not archived.
  All of these are refused with `invalid_base_profile`.
- **Setting or changing the base.** `PUT /api/v1/profiles/:id/base` with `{ baseProfileId }`, or
  `null` to clear it. A new profile can name one when it is created (`baseProfileId` on
  `POST /api/v1/profiles`). Recorded as `profile.base_changed` (or in `profile.created`). Refused
  while the profile sets its own value for a setting or package the new base locks: clear those on
  the profile first. Also refused when a device on the profile does not have a creation field the
  new base locks. Clearing the base is always allowed.
- **What devices see.** Devices on the profile resolve through the new base from the next read.
  The base's Ensure packages are installed with no new approval. They were approved when they were
  set, the same as when a device moves onto a profile.
- **Editing a base** reaches every profile that extends it. Locking a creation field on a base is
  refused when a profile that extends it sets another value, or when a device on the base or on
  one of those profiles has another value.
- **Where the chain is read.** A device row carries only its `profileId`. `withBaseProfile`
  (`domain/profile/chain.ts`) reads the base. The setting resolvers (`domain/device/settings.ts`,
  `logging/settings.ts`) fill it in themselves when the caller leaves it out. So do the package
  manifest paths (`DeviceService`, the "no undeclared software" check, manifest history), the
  lock checks (`applySettingChange`, `updateOrgPackages`, `DeviceService.updatePackages`),
  elevation policy, device creation, moves and resize.
- A device's package history includes edits to its profile's current base. The packages table
  says "From the base profile" for an entry the base declares (`sourceProfileId` on the row).

**No wizard prefill.** A device is created with an empty manifest and empty setting overrides; it
*inherits* org defaults live through resolution, it does not *copy* them at creation time. A later
change to an org default is immediately visible on every device that hasn't overridden it — this
is the whole point of resolving at read time rather than prefilling at creation time. See
`DeviceService.create` (`apps/control-plane/src/domain/device/DeviceService.ts`) — it inserts
only the `devices` row itself, never any `device_packages` or `setting_values` rows.

## The `source` field convention

Both `settingValues` (`packages/schema/src/tables/setting.ts`) and `devicePackages`
(`packages/schema/src/tables/device-package.ts`) carry two scope-shaped fields that look similar
but answer different questions:

- **`scopeType` / `scopeId`** — *where this row is declared.* A row with `scopeType: "org"` was
  written against the org; a row with `scopeType: "device"` was written against one specific
  device. This is a property of the row itself, fixed at write time.
- **`source`** — *which scope's row won resolution*, attached to the *resolved* value returned by
  `resolveSetting()`, not to a raw row. For a raw `settingValues`/`devicePackages` row, `source`
  is currently always equal to that row's own `scopeType` (a row can only ever be the winner for
  its own scope), but the two fields exist separately because a future scope kind (e.g. a
  SCIM-synced value, per `docs/cloud-auth.md`-adjacent identity work) could populate `source` with
  something that isn't a chain-scope literal, without needing a fourth `scopeType`.

The wire contract (`packages/contracts/src/domains/devices.ts`) exposes `source` on every
*resolved* manifest entry (`ResolvedPackageManifestEntry`) precisely so the console's
`LineageGutter`/`SettingRow` components (`docs/frontend.md`) can render "this came from org" vs.
"this is a device-level override" without a separate lookup. `LineageGutter`'s `source: Level`
prop is fed directly from this field.

## `resolveSetting()` — the one resolution algorithm

`packages/schema/src/resolve-setting.ts` is the single implementation of "lowest level wins" in the
codebase. Its shape:

```ts
export function resolveSetting<T>(
  key: string,
  rows: ReadonlyArray<SettingRow<T>>,
  chain: { orgId: string; profileId?: string | null; baseProfileId?: string | null; deviceId: string },
): ResolvedSetting<T> | undefined
```

It looks for a `device`-scoped row for `key` first, then (if `chain.profileId` is set) the
profile's row, then (if `chain.baseProfileId` is set too) the base's row, then an `org`-scoped
row, and returns the first match with its `value`, `source` and `resolvedFromScopeId`. A row from
the base has `source: "profile"`; `resolvedFromScopeId` says which profile. No row at any scope
means `undefined` — there is no default baked into the function itself.

**The package manifest reuses this function rather than reimplementing the chain walk.**
`resolveManifest()` (`apps/control-plane/src/domain/device/manifest.ts`) treats each distinct
`packageName` across a device's `org`/`profile`/`device`-scoped `device_packages` rows as a
`resolveSetting()` key:

```ts
const settingRows: ReadonlyArray<SettingRow<PackageManifestValue>> = rows.map((row) => ({
  scopeType: row.scopeType,
  scopeId: row.scopeId,
  key: row.packageName,          // the package name IS the setting key
  value: { versionPin: row.versionPin, locked: row.locked },
  source: row.source,
}));
```

...then calls `resolveSetting(packageName, settingRows, chain)` once per distinct package name and
collects the winners. This is why `devicePackages` is its own table rather than rows inside
`settingValues` keyed by a `pkg:<name>` string convention: a manifest is a *set* of independently
addable/removable named entries (not one keyed value), so it gets a table shaped like the domain
concept — while still sharing the exact same resolution algorithm, not a parallel one that could
drift from it.

## What a package manifest entry says

A manifest entry says a device **may** have a package, and optionally pins the version it may have
(`docker`, `nodejs 20`). Each entry also has a setting. The setting says what Cloudable does about
the package:

- **Allowed** (`allowed`, the default). A device may have it. Nothing installs it until a person
  asks.
- **Ensure installed** (`ensure_installed`). Cloudable installs it when it is missing. It never
  updates it.
- **Ensure latest version** (`ensure_latest`). Cloudable installs it when it is missing. It also
  updates it when the package repository has a newer version.

Nothing else moves a device towards its manifest. An Allowed package is installed or removed only
when a person asks, per package (`domain/device/package-actions.ts`). Each action is recorded as a
request, an outcome, and a failure if there was one.

Who may ask: the device's owner, or an admin. An install also needs an approval
(`package_install`, one approver by default, set on the Organisation page) and is queued only
once it is approved (`domain/device/package-request.ts`). A removal is queued at once. Which
packages a device *may* have, and their settings, are configuration. So only an admin edits a
manifest, at either scope.

That split is why a device's packages table has two independent columns. A package can be allowed
and absent because nobody has installed it yet. It can be present and disallowed because somebody
installed it anyway. The second is exactly what the compliance check is looking for.
There is no dependency resolution here; that is the device's own package manager's job. Rows
live in `devicePackages`, one per `(scopeType, scopeId, packageName)` (enforced by a unique index,
`device_packages_scope_package_idx`), which is also the upsert key `DeviceService.updatePackages`
writes against.

The HTTP-editable surface for this unit is `PATCH /api/v1/devices/:id/packages`
(`apps/control-plane/src/http/routes/devices.ts`), which only ever writes `device`-scoped rows.
The org's own defaults are edited through `PATCH /api/v1/organisation/packages`
(`domain/organisation/packages.ts`); the schema, `resolveManifest()`, and the lock check below are
scope-generic and shared by both.

## Ensure settings

The two Ensure settings are the only way Cloudable installs a declared package without a person
asking for it at that moment. The rules are in `domain/device/package-ensure.ts` and
`domain/device/ensure.ts`.

### Setting one

- An edit sends `setting` on an upsert, at org or device scope. An omitted `setting` keeps the
  current value.
- Moving a package to an Ensure setting needs a `package_ensure` approval. So does moving between
  the two. The mode is set on the Organisation page. The default is `single`.
- That edit is not written until the approval is granted. The response lists it under
  `ensureApprovals`, with the approval id and its status. Other edits in the same request apply at
  once.
- When the org's mode is `none`, the approval is granted at once and the edit is written.
- Moving back to Allowed applies at once. It cannot make Cloudable install anything.
- The installs an Ensure setting causes need no approval of their own. The setting's approval
  covers them.
- apt, npm, pipx, cargo and nix packages can be ensured on a cloud device, and `brew:` ones on a
  Mac. `home:` and `mac:` ones cannot. The one list is `INSTALLABLE_PACKAGE_MANAGERS` in
  `packages/contracts`. Ensuring any other name is refused with a 422 `invalid_ensure_setting`.
- Ensure latest version with a version pin is refused the same way. The two contradict each other.
- Ensure installed with a version pin installs the pinned version. Not for `brew:`: Homebrew
  installs only the current version, so a pinned `brew:` entry set to Ensure installed is refused
  too (`version_pin_not_installable`, `canInstallAtPin`). Declare the versioned formula instead
  (`brew:python@3.12`).
- Both checks run before any approval is asked for. An approver is never asked about an edit that
  would then be refused.

### What gets queued, and when

Each time the agent reports, the control plane looks at every Ensure package on that device
(`DeviceService.ensurePackages`). It queues an install in three cases:

- The package is missing. This applies to both Ensure settings.
- The setting is Ensure installed with a version pin, and the installed version is not one the
  pin allows (`pin_mismatch`). The pin is what was approved, so Node 18 on a device where
  `nodejs` is pinned to `24.*` is replaced without a second approval. apt packages only: npm,
  pipx and cargo pins are ranges in their own syntax, and a Nix pin is a commit. A pin may be a
  pattern, matched the way apt matches it (`24.*` allows `24.22.3-1nodesource1`;
  `version-pin.ts`).
- The setting is Ensure latest version, and the version the repository offers differs from the
  installed one.

The agent reports what the repository offers (`availablePackageVersions`). It reads it with
`apt-cache policy`. It never runs `apt-get update` itself. So "newer" means newer in the package
lists the device already has. Ubuntu refreshes those daily. A Mac reads it with
`brew outdated`, at most once an hour, without `brew update`. Homebrew's lists are refreshed when
its owner uses it, and by Cloudable before each install or upgrade (see "Macs").

Without a pin, Ensure installed never updates a package. With one, it never moves a package
that matches the pin, even when a newer matching version is offered. A replacement that
succeeded and still left the wrong version (a held package) waits the retry time before it is
tried again.

Each queued install is recorded as `device.package_action_requested`. Its actor is `system`. Its
payload says which setting caused it (`trigger`), whether the package was missing, outdated or
off its pin
(`ensureReason`), and the versions it moves between (`fromVersion`, `toVersion`). The people
behind it are on the setting's approval and its `setting_changed` event.

Nothing is queued for:

- an excluded entry, or a part whose parent is not allowed
- a package the device's image shipped with
- a package that already has an action waiting or running
- a package whose last Ensure action finished less than five minutes ago. A report already on its
  way can still describe the device from before the action.
- an archived device

### When an install fails

After an Ensure install fails or expires, Cloudable waits before it tries again. The wait is the
org setting `packages.ensureRetryHours`. It is 1 to 720 hours. The default is 24. An admin changes
it with `PATCH /api/v1/organisation` (`ensureRetryHours`). The change is recorded as
`org.setting_changed`.

An update can succeed and still leave the package behind, for example when apt holds it. Cloudable
then waits the same time before it tries that update again.

The device's packages view shows the wait. A row has `ensureFailure` with `failedAt`, `reason` and
`nextAttemptAt`. It also has `setting` and `availableVersion`.

### Removing an ensured package

A request to uninstall a package set to Ensure is refused with `ensured_package`. Cloudable would
install it straight back. Set it to Allowed first.

### Older agents

An agent from before this feature does not report what the repository offers. Its device still
gets missing Ensure packages installed. It does not get Ensure latest version updates.

## Removing, and excluding

These are different edits and resolve differently:

- **Removing** (`removals`) deletes this device's own row. If the org declares the package, the
  device goes straight back to inheriting it. Removal means "stop overriding", not "get rid of it".
- **Excluding** (`excluded: true` on an upsert) writes a device row saying the package must not be
  here, which beats the org's entry. There is no way to express this by removing a row, since the
  absence of a row already means "inherit".

An excluded entry still resolves — the console renders it and offers to lift it — but it is not
*declared*. `declaredPackages()` (`domain/device/manifest.ts`) is the effective install set, and
every caller that means "what this device may have" goes through it: what the provider is asked
to create (`DeviceService.create`), the allowed list served to the agent on poll, and undeclared
software detection. So a package that is excluded and installed
anyway reads as undeclared software and surfaces as drift, which is the point of excluding it.

Lifting an exclusion that is all the device row ever said deletes the row rather than rewriting it
as `excluded: false`. Excluding a package the device had no row for writes one with no version of
its own (the upsert fallback reads the device's own row, never the chain — see below), so flipping
that row back would leave a device-level entry declaring "any version", quietly shadowing
the org's version pin from then on. Undoing an exclusion has to put the device back where it started, which
is inheriting.

Excluding is an override like any other, so a lock above blocks it: `findLockConflicts()` sees the
edited package name and rejects the whole edit with the same 422 below. A device that could opt out
of a locked package would make the lock decorative.

## Locking

**The org or a profile can lock an entry.** A locked entry cannot be overridden *below* its own
scope: an org lock binds profiles and devices, a base profile's lock binds the profiles that
extend it and their devices, a profile lock binds its devices. Trying to
override one is a validation error at edit time, not a silent no-op later. "Locked" was called
"pinned" until 2026-11; it was renamed because it clashed with version pins (`nodejs 20`), which
are a different thing. Recorded events keep the old field name `pinned` in their payloads, so every
change on record has one shape.

**Settings.** `applySettingChange` refuses a device-scope write when the org's, the profile's
base's or the device's profile's row for that key is locked, and a profile-scope write when the
org's or its base's row is locked (`LockedSettingError`, 409). This applies to every key.

**Packages.** `findLockConflicts()` (`apps/control-plane/src/domain/device/manifest.ts`), given the
existing rows relevant to an edit and the package names it touches, reports a conflict for every
edited name that has a `locked: true` row at a **strictly higher** scope than the edit's target.
Editing at the same scope that owns the lock, or at a higher scope than any existing lock, is not
"below" and is never reported. Its `baseProfileId` argument says which profile rows are the base's:
those rank above the profile's own, so a base lock binds a profile edit.

`DeviceService.updatePackages` and `updateOrgPackages` run this check before writing anything: if
any conflict is found, the whole edit is rejected with `PackageLockConflictError`, serialized as
**`422 Unprocessable Entity`**:

```jsonc
{
  "error": {
    "code": "locked_entry_conflict",
    "message": "1 package(s) are locked above the device scope and cannot be overridden below.",
    "requestId": "...",
    "details": { "conflicts": [{ "packageName": "docker", "lockedAtScope": "org", "lockedAtScopeId": "...", "lockedVersionPin": "24" }] }
  }
}
```

No row is written and no event is emitted when this happens. This is deliberately
**edit-time-only**: a lock does not retroactively change what `resolveManifest()` returns for a
row written *before* the lock was set. Reconcile never silently drops such a row either. The lock
only ever blocks a *new* write attempt.

## Allowlist detection

`buildPackagesView` / `undeclaredFromView` (`apps/control-plane/src/domain/device/packages-view.ts`)
are the pure data path behind both the device's packages table and the "no undeclared software"
check: given a resolved manifest, the inventory the agent reported, and the image baseline, they
return what is installed that nothing allows and that did not ship with the image.

Subtracting the baseline is what makes the answer usable. A real Ubuntu server image carries several
hundred packages; without it, every device reports several hundred findings on its first check-in.

Dependencies are subtracted too. The agent reports which installed packages someone asked for on
purpose (`apt-mark showmanual`). Anything else came in because one of those needed it, and is judged
through the package that pulled it in. Declaring `build-essential` therefore does not leave gcc, make
and binutils reading as undeclared. A package named on an install command line is marked manual by
apt, so it is still judged on its own. Two limits: a dependency left behind after its parent is
removed is not flagged, and an agent that cannot tell (no apt, or an older agent) reports nothing, so
every installed package counts, as before.

### Other package managers, and the home folder

A manifest entry is an apt name, or `<manager>:<name>` for anything else (`PACKAGE_MANAGERS` in
`packages/contracts/src/domains/agent-protocol.ts`). apt names cannot contain a colon, so existing
names keep their meaning.

| Prefix | What | Reported by the agent |
| :--- | :--- | :--- |
| none | apt package | yes, `dpkg-query` |
| `npm:` | global npm tool (`npm:@openai/codex`) | yes, `npm ls -g` as the device's user |
| `pipx:` | pipx tool | yes, `pipx list` as the device's user |
| `cargo:` | `cargo install`ed crate | yes, `cargo install --list` as the device's user |
| `nix:` | package in the device user's Nix profile, by nixpkgs attribute (`nix:ripgrep`, `nix:python3Packages.black`) | yes, `nix profile list` as the device's user |
| `home:` | software in the home folder no manager knows about (Playwright's Chromium) | no, declaration only |
| `mac:` | Mac app, by bundle id (`mac:com.google.Chrome`) | yes, from `/Applications`, on a Mac |
| `brew:` | Homebrew formula or cask on a Mac (`brew:jq`, `brew:visual-studio-code`) | yes, `brew list` as Homebrew's owner, on a Mac |

Only global tools. Project dependencies (`node_modules`, virtualenvs) are not reported, and nothing
scans folders, so a `home:` entry is a record of what is allowed, never a detection.

### Installing through other managers

apt, npm, pipx, cargo and Nix packages can all be installed through Cloudable, by a person or by
an Ensure setting (`INSTALLABLE_PACKAGE_MANAGERS` in the contracts package). So can `brew:` on a
Mac (see "Macs"). `home:` and `mac:` cannot. The same `package_install` approval covers every
manager.

apt runs as root. The other four run as the device user (`apps/agent/src/user-package-actions.ts`),
because that is where their tools live and where the agent reads them from, and so package install
scripts never run as root.

- **The manager must already be there.** Cloudable never installs one on its own. A person asks
  for `npm`, `pipx`, `cargo` or `nix-setup-systemd` through apt first. Without it the install
  fails with "npm is not installed for user cloudable".
- **npm.** Ubuntu's npm installs global tools into `/usr/local`, which the user cannot write. Before
  the first Cloudable npm install, if the user's global folder is not writable, the agent points
  it at `~/.local` in the user's `~/.npmrc` and says so in the action result. The inventory reads
  both `~/.local` and `/usr/local`, so a tool installed with sudo earlier still counts. Every
  npm, pipx and cargo command runs in the user's home, so a project's `.npmrc` or
  `.cargo/config.toml` never decides where a tool goes.
- **cargo.** Compiles from source, so its actions may run for up to 35 minutes before they
  expire. Ubuntu 24.04's cargo is Rust 1.75, and many current crates need a newer one: the
  install then fails with cargo's own "requires rustc 1.88 or newer". Pin an older version of the
  crate, or have the person use rustup. While the org scans tools (scope `os_and_tools`), the
  agent puts cargo-auditable on the device right before the install, and the install goes
  through it so the result can be scanned.
- **Nix** needs Ubuntu 24.04 (Nix 2.18). Ubuntu 22.04's Nix 2.6 is refused. Installing the apt
  package `nix-setup-systemd` also adds the device user to `nix-users`, which the Nix daemon
  requires, and writes `/etc/profile.d/cloudable-nix.sh` to put `~/.nix-profile/bin` on PATH.
  Both are part of that one recorded action, and removing the package undoes them.

**Version pins per manager.** A pin on an npm, pipx or cargo package is a version in that
manager's own syntax (`^3.3.0`, `24.1.0`). apt pins are free text, as before. A Nix pin is
different: Nix has no per-package version. A **nixpkgs commit** fixes the version of every package
in it. So an org sets one commit, `packages.nix.snapshot` (an admin, on the Organisation page or
`cloudable org update --nix-snapshot <commit>`), and every device's `nix:` packages install from
it. Moving it forward is how Nix packages get newer versions, and what *Ensure latest version*
means for them. A `nix:` entry's own pin, a full 40-character commit, wins over the org's. With
neither set, a Nix install is refused rather than take whatever nixpkgs is newest that day.

Running actions expire per manager and per batch (`expiredActionIds` in
`domain/device/package-actions.ts`). The agent runs one poll's actions one at a time, so an apt
install handed out together with a cargo build gets the build's time as well as its own.

### Approved apt repositories

Ubuntu's own archives do not have everything. Node 24, for example, is only in NodeSource's
repository. An org can trust such a repository (`domain/organisation/apt-repositories.ts`):

- An admin asks to add it with its name, `https` URL, suite, components and the vendor's
  ASCII-armored signing key (`POST /api/v1/organisation/apt-repositories`, the Organisation
  page's Packages tab, or `cloudable org repos add`). Cloudable computes the key's fingerprint,
  so the approver can check it against the vendor's.
- Adding or removing one needs an `apt_repository` approval. The mode is on the Organisation
  page; the default is one approver. Nothing is written until it is granted. It is then
  recorded as `org.apt_repository_added` or `org.apt_repository_removed`.
- It is org-wide. Profiles and devices cannot add their own.
- A repository installs nothing by itself. Its packages are ordinary apt entries in a manifest,
  with the usual Allowed / Ensure settings. Pin `nodejs` to `24.*` (or a full version) to stay on
  24: with NodeSource added, *Ensure latest version* follows NodeSource's newest.
- Removing one leaves installed packages alone. A removed repository stays on record.
- Every live device gets the change on its next poll (`settings.aptRepositories`). The agent
  writes `/etc/apt/sources.list.d/cloudable-<id>.sources` and its key, removes files for
  repositories no longer listed, and runs `apt-get update` (see `docs/agents.md`). It does not
  write a repository another file on the device already sets up: two copies with different keys
  stop apt from working. Approving a feed a vendor installs itself (Microsoft's, for Defender)
  therefore does nothing on devices that have it. It reports
  which repositories it has in place, and the control plane records each as
  `device.apt_repository_configured` or `device.apt_repository_removed`.
- **Unapproved sources are drift.** The agent reports every apt source on the device. Any that is
  not Ubuntu's own (`UBUNTU_APT_HOST_PATTERN`), not an approved repository in its own
  `cloudable-<id>` file, and not Microsoft's feed while the org has Defender on, is recorded as
  `device.drift_detected` with `undeclaredAptSources`, and fails the `no-unapproved-apt-sources`
  compliance check. Cloudable never removes such a source; it only flags it.
- Vulnerability scans may miss findings in third-party packages. See
  `docs/vulnerability-scanning.md`.

### Macs

A Mac reports its apps as `mac:` entries and its Homebrew software as `brew:` entries. How the
agent reads them: `docs/agents.md`, "Software inventory". Cloudable reads a Mac's apps and never
changes them. It installs, updates and removes Homebrew packages, only through a recorded
decision: a person asks (with the same `package_install` approval as on a cloud device), or an
admin sets the entry to an Ensure setting.

- **Each device sees only its own kind.** A cloud device never reports `mac:` or `brew:`, and a Mac
  never reports apt, npm, pipx, cargo, nix or `home:`. So the resolved manifest is filtered by the
  device's kind before it is compared (`manifestForDeviceKind` in `domain/device/manifest.ts`). A
  Linux-only org manifest does not make a Mac show anything missing, and `mac:` entries never show
  missing on a cloud device. The filter is `packageAppliesToDeviceKind` in the contracts package.
- **`mac:` is Allowed only.** Ensure installed and Ensure latest version are refused with a 422
  `invalid_ensure_setting`, at every scope, like `home:`. The console disables those options. A
  person cannot ask to install or remove a `mac:` app either. A version pin is accepted and
  compared as reported.
- **`brew:` works like the Linux managers.** Allowed: a person asks, an approver says yes, the
  agent installs it. Ensure installed: Cloudable installs it when missing. Ensure latest version:
  also upgrades it when `brew outdated` lists it. A removal is queued without an approval, and is
  refused for an ensured entry (`ensured_package`). A version pin is compared as reported, but
  cannot be installed: see "Ensure settings". On a cloud device a `brew:` name is refused, and on
  a Mac an apt or other Linux name is refused (`read_only_device`).
- **Formula or cask.** `brew:<name>` is a formula or a cask. The agent asks Homebrew
  (`brew info --json=v2`). What is installed wins. Otherwise a formula wins over a cask of the same
  name. To install an app, declare its cask (`brew:visual-studio-code`).
- **How the agent runs Homebrew.** As Homebrew's owner, never as root, and never interactive. It
  runs `brew update` before an install or upgrade, at most once an hour. Details and failure
  reasons: `docs/agents.md`, "Homebrew actions". In short, it fails cleanly and installs nothing
  when Homebrew is missing or older than 7.0 (`homebrew_missing`, `homebrew_too_old`), when
  Homebrew belongs to another macOS user than the one signed in (`homebrew_owner_mismatch`), and
  when a cask runs a macOS installer that needs an administrator's password
  (`needs_admin_password`). Cloudable never installs Homebrew and never types a password. Each
  outcome event says which macOS user's Homebrew ran it (`osUser`).
- **A sleeping laptop.** An action waits until the Mac next polls. Its expiry clock starts only
  when the agent collects it, so a Mac asleep for a week still gets it when it wakes. A collected
  Homebrew action expires 40 minutes later if no result came, for example because the lid closed
  mid-install. That is recorded as a failure, and an Ensure setting tries again after the retry
  wait.
- **Apple's own apps are baseline.** A Mac has no image to take a baseline from. Instead every
  `mac:com.apple.*` app counts as shipped with the Mac (`isMacBaselinePackage`). That covers what
  macOS installs (Safari) and what Apple sells or gives away (Xcode, Pages, Keynote). None of them
  is ever flagged. No other baseline is taken from a Mac's first report.
- **Homebrew dependencies.** A formula counts as on purpose only when it was installed on
  request and no other installed formula needs it (`brew leaves --installed-on-request`).
  Homebrew's on-request flag alone is not enough: it is set on many libraries that came in for
  something else (folly and the rest of watchman's). Every other formula is a dependency and is
  judged through its parent, like apt's. Every app and every cask counts as on purpose.
  Trade-off: a formula someone asked for that another formula also needs is judged through that
  other one. Declare the other one and the first is covered.
- **A cask and its app.** A cask's app shows once, as the cask: `brew:google-chrome`, not also
  `mac:com.google.Chrome`. The agent sees which apps a cask linked into `/Applications` and leaves
  them out of `mac:` (`docs/agents.md`, "Software inventory"). So allowing the cask covers the
  app. A manifest entry that allowed the `mac:` name before now shows as allowed and not
  installed. That is fine: remove it, or keep it as a part of the cask (`partOf`, see "Parts").
  Another copy of the app that no cask put there is still reported as `mac:` and judged on its
  own. An app installed without Homebrew is `mac:` as before. A `mac:` parent cannot be
  installed, so to have Cloudable install an app, declare its cask.
- **Copies of one app.** Every copy of an app is reported to the control plane, with its path and
  version, as the posture's `appCopies`. The "no duplicate app copies" check flags a Mac with
  any. The Manifest tab says "2 copies" on an installed `mac:` row that has more than one.
- **Old agents.** A Mac agent from before inventory sends no inventory. Its Mac stays out of the
  "no undeclared software" check until a newer agent reports one.

### Parts

An entry can name another declared entry as its parent (`partOf`). A part is allowed only while its
parent is: not excluded, present in the resolved manifest, and itself allowed if it is a part. Remove
or exclude the parent and every part reads as undeclared again. A cycle of parts allows nothing. The
parent can be from another manager and another scope: `xvfb` and `home:playwright-chromium` are
parts of `npm:playwright`. This is for links apt cannot see. Plain apt dependencies need no part
entry, as above. `allowedPackageNames` in `domain/device/manifest.ts` is the one rule, used by the
check, the packages table and the allowed list the agent polls.

One definition, two consumers, deliberately: the table a person looks at and the finding an auditor
reads are computed by the same function, so they cannot disagree. Neither has any license to act.
Removing a package is always an explicit per-package action someone asked for. Ensure settings only
ever install. They never remove undeclared software.

## Events

`DeviceService` emits `device.created` on creation (with the device's `profileId`) and one
`device.setting_changed` event per
edited package name on a successful `updatePackages` call (all sharing one `correlationId` per
request) — see `apps/control-plane/src/domain/device/events.ts`. Each `device.setting_changed`
payload's `previous`/`current` are the resolved value
(`{ versionPin, pinned, excluded, partOf, description, setting }`, where `pinned` is the lock flag's
stored name, or `null` if the package isn't in
the manifest on that side) computed via `resolveManifest()` *before* and
*after* the write, and `overridesLevel` is the `source` of the *previous* resolved value (or
`"none"` if the package had no prior resolved value at all) — i.e. which level's effective value
this edit just superseded. `org.setting_changed` for an org package carries the org entry: `packageName`, `versionPin`,
`pinned`, `partOf`, `description` and `setting`. `profile.setting_changed` for a profile package
carries the same entry plus `profileId`. Events recorded before settings existed have no `setting`.
Those packages were all Allowed.

A device's package history (`GET /api/v1/devices/:id/manifest-history`) includes its own edits,
the org's, and those to its current profile. Edits to a profile it was on earlier are not included.

An Ensure setting that waited for approval is written, and its event recorded, when the approval is
granted. The event is attributed to the person who asked, not the approver.

An install that an Ensure setting causes is recorded as `device.package_action_requested` with
actor `system`. See "Ensure settings" above for its payload.

Both write paths namespace the event's `key` as `package:<name>` (`packageSettingKey()`), the org
path via `orgPackageSettingKey`, which now re-exports it. The prefix is load-bearing in two places:

- `logging/tier-filter.ts` never drops a `device.setting_changed` carrying one. Without that, an
  org on logging tier 1 would keep every org-level package change (`org.setting_changed` is tier 1)
  and silently discard every per-device one (tier 2), leaving the manifest history on a device's
  own page with holes in it that nothing in the product explains.
- `GET /api/v1/devices/:id/manifest-history` (`domain/device/manifest-history.ts`) selects on it.
  That endpoint is a read-only projection over the event log: every package change affecting one
  device, newest first, its own rows and the org's. Org rows are included because an org edit
  changes what the device resolves to, and `org.setting_changed` carries `deviceId: null`, so it
  could not reach a device-filtered view any other way. Edits recorded before the device path
  adopted the prefix are keyed by a bare package name and do not appear there; they are still in the
  raw event stream on the Audit page.
