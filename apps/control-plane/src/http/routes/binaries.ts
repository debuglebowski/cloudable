import { readFileSync } from "node:fs";
import path from "node:path";
import { HttpApiBuilder, HttpRouter, HttpServerResponse } from "@effect/platform";
import { Effect } from "effect";
import { config } from "../../config";
import { getMacPackage } from "../../domain/agent-update/release";
import { CARGO_AUDITABLE_BINARY_FILES } from "../../domain/vulnerability-scan/scan-tools-release";
import { SCANNER_BINARY_FILES } from "../../domain/vulnerability-scan/scanner-release";

/**
 * `GET /_internal/binaries/:target` — serves the compiled agent +
 * tunnel-daemon binaries (`Dockerfile` copies them to `config.agentBinariesDir`)
 * so `ProvisioningService.azure.ts`'s cloud-init can `curl` them onto a
 * fresh VM at boot. A brand-new Ubuntu VM has no Bun/Node to run TS source
 * with — only a standalone binary works. Also serves the vulnerability scanner, to an agent
 * that was told to install it.
 *
 * Deliberately unauthenticated: these binaries aren't secret (same posture
 * as the public GHCR control-plane image) and the device curling them
 * hasn't attested yet — it can't have, it doesn't have an agent running to
 * attest WITH until this succeeds.
 *
 * Not an `HttpApiEndpoint` — same reasoning as `agent-wake.ts`'s raw route:
 * this serves a binary file response, not a typed JSON schema.
 *
 * `TARGETS` is a fixed allowlist, not a path built from the URL param
 * directly — `:target` only ever selects an entry, never contributes to
 * the filesystem path, so there's no path-traversal surface regardless of
 * what a caller sends.
 */
const TARGETS: Record<string, string> = {
  "agent-manifest.json": "agent-manifest.json",
  "cloudable-agent-linux-x64": "cloudable-agent-linux-x64",
  "cloudable-agent-linux-arm64": "cloudable-agent-linux-arm64",
  // The Mac agent (Apple Silicon only, decision D7). Fetched by the Mac install script
  // (`/install/mac.sh`) and by the Mac agent's own self-update.
  "cloudable-agent-darwin-arm64": "cloudable-agent-darwin-arm64",
  "cloudable-tunnel-daemon-linux-x64": "cloudable-tunnel-daemon-linux-x64",
  "cloudable-tunnel-daemon-linux-arm64": "cloudable-tunnel-daemon-linux-arm64",
  // The vulnerability scanner. Not fetched by cloud-init like the rest: an agent downloads it
  // only after an admin turns scanning on, and checks it against the SHA-256 the poll gave it.
  // Names come from `SCANNER_BINARY_FILES`, the same list the manifest reader accepts.
  [SCANNER_BINARY_FILES["linux-x64"]]: SCANNER_BINARY_FILES["linux-x64"],
  [SCANNER_BINARY_FILES["linux-arm64"]]: SCANNER_BINARY_FILES["linux-arm64"],
  // cargo-auditable, for scope os_and_tools. Same rules as the scanner.
  [CARGO_AUDITABLE_BINARY_FILES["linux-x64"]]: CARGO_AUDITABLE_BINARY_FILES["linux-x64"],
  [CARGO_AUDITABLE_BINARY_FILES["linux-arm64"]]: CARGO_AUDITABLE_BINARY_FILES["linux-arm64"],
};

/**
 * The Mac install script (`install-mac.sh`, next to this file), as served at
 * `GET /install/mac.sh`. Read once. It holds no secret; the enroll token is its argument.
 */
const MAC_INSTALL_SCRIPT = readFileSync(path.join(import.meta.dir, "install-mac.sh"), "utf8");
const URL_PLACEHOLDER = "__CLOUDABLE_CONTROL_PLANE_URL__";

/**
 * The script with this control plane's URL in it, or null when the URL could break out of the
 * single quotes it sits in. A URL never needs a quote, a backslash, a space or `$`; refusing one
 * is cheaper than escaping it.
 */
export const macInstallScriptFor = (controlPlaneUrl: string): string | null => {
  const url = controlPlaneUrl.replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s'"`\\$]+$/.test(url)) return null;
  return MAC_INSTALL_SCRIPT.replaceAll(URL_PLACEHOLDER, url);
};

export const BinariesRouteLive = HttpApiBuilder.Router.use((router) =>
  Effect.gen(function* () {
    yield* router.get(
      "/_internal/binaries/:target",
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const target = params.target;
        const filename = target ? TARGETS[target] : undefined;
        if (!filename) {
          return yield* HttpServerResponse.text("unknown binary target", { status: 404 });
        }
        return yield* HttpServerResponse.file(path.join(config.agentBinariesDir, filename), {
          contentType: "application/octet-stream",
        });
      }),
    );
    // The Mac agent installer (Mac plan, section 2). Unauthenticated for the same reason as the
    // binaries: the Mac running it has no credential yet, and the script holds no secret.
    yield* router.get(
      "/install/mac.sh",
      Effect.gen(function* () {
        const script = macInstallScriptFor(config.controlPlaneBaseUrl);
        if (script === null) {
          return yield* HttpServerResponse.text(
            "the control plane URL cannot go into a shell script\n",
            { status: 500 },
          );
        }
        return yield* HttpServerResponse.text(script, {
          contentType: "text/x-shellscript; charset=utf-8",
          headers: { "cache-control": "no-store" },
        });
      }),
    );
    // The Mac installer package (docs/agents.md, "The installer package"). The same for every
    // Mac and holds no secret, so unauthenticated like the binaries. Its SHA-256 is in
    // `agent-manifest.json` under `macPackage`. Only an image CI built with a Mac has one.
    yield* router.get(
      "/install/mac.pkg",
      Effect.gen(function* () {
        const pkg = getMacPackage();
        if (pkg === null) {
          return yield* HttpServerResponse.text("this control plane has no Mac package\n", {
            status: 404,
          });
        }
        return yield* HttpServerResponse.file(path.join(config.agentBinariesDir, pkg.file), {
          contentType: "application/octet-stream",
          headers: { "content-disposition": 'attachment; filename="cloudable-agent.pkg"' },
        });
      }),
    );
  }),
);
