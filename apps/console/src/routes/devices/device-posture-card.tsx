import type { DevicePostureView } from "@/api/devices";
import { Freshness } from "@/components/freshness";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/** Days security updates may stay pending before the "OS patched" check fails. Mirrors
 * `SECURITY_UPDATE_WINDOW_DAYS` in the control plane (`compliance/checks/posture.ts`). */
const SECURITY_UPDATE_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

type Tone = "ok" | "bad" | "unknown";

const TONE_VARIANT: Record<Tone, BadgeProps["variant"]> = {
  ok: "ok",
  bad: "drift",
  unknown: "outline",
};

function Fact({
  label,
  tone,
  text,
  note,
}: { label: string; tone: Tone; text: string; note?: string | undefined }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex flex-wrap items-center gap-1.5 text-sm">
        <Badge variant={TONE_VARIANT[tone]}>{text}</Badge>
        {note && <span className="text-xs text-muted-foreground">{note}</span>}
      </dd>
    </div>
  );
}

function onOff(value: boolean | null | undefined, on = "On", off = "Off"): [Tone, string] {
  if (value === true) return ["ok", on];
  if (value === false) return ["bad", off];
  return ["unknown", "Unknown"];
}

const sourceNote = (source: string | null) =>
  source === "azure_platform" ? "Azure platform" : undefined;

/**
 * What the device's agent last said about its own security, plus what Azure guarantees.
 * Read-only: Cloudable changes nothing on the device because of it. The compliance tab
 * shows which of these fail a check.
 */
export function DevicePostureCard({ posture }: { posture: DevicePostureView }) {
  const reported = posture.reported;
  const [diskTone, diskText] = onOff(posture.diskEncrypted.value, "Encrypted", "Not encrypted");
  const [firewallTone, firewallText] = onOff(posture.firewallEnabled.value);
  const [autoTone, autoText] = onOff(reported?.autoUpdatesEnabled);

  const pending = reported?.pendingSecurityUpdates ?? null;
  const since = posture.securityUpdatesPendingSince;
  const overdue =
    since !== null && Date.now() - new Date(since).getTime() > SECURITY_UPDATE_WINDOW_DAYS * DAY_MS;
  const updatesTone: Tone = pending === null && since === null ? "unknown" : overdue ? "bad" : "ok";
  const updatesText =
    pending === null
      ? since === null
        ? "Unknown"
        : "Pending"
      : pending === 0
        ? "None"
        : String(pending);
  const updatesNote =
    since !== null
      ? `pending since ${new Date(since).toLocaleDateString()}`
      : reported?.pendingUpdates
        ? `${reported.pendingUpdates} ${reported.pendingUpdates === 1 ? "update" : "updates"} in total`
        : undefined;

  const isMac = reported?.platform === "darwin";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Security posture</CardTitle>
        <CardDescription>
          {posture.reportedAt ? (
            <span className="inline-flex items-center gap-1.5">
              As the device's agent last reported it
              <Freshness occurredAt={posture.reportedAt} recordedAt={posture.reportedAt} />
            </span>
          ) : (
            "The device's agent has not reported its posture yet. An older agent does not."
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
          <Fact
            label="Disk"
            tone={diskTone}
            text={diskText}
            note={sourceNote(posture.diskEncrypted.source)}
          />
          <Fact
            label="Firewall"
            tone={firewallTone}
            text={firewallText}
            note={sourceNote(posture.firewallEnabled.source)}
          />
          <Fact
            label="Security updates pending"
            tone={updatesTone}
            text={updatesText}
            note={updatesNote}
          />
          <Fact label="Automatic updates" tone={autoTone} text={autoText} />
          <div className="flex flex-col gap-1">
            <dt className="text-xs text-muted-foreground">OS</dt>
            <dd className="text-sm">
              {reported?.osName ? `${reported.osName} ${reported.osVersion ?? ""}`.trim() : "—"}
            </dd>
          </div>
          {isMac && (
            <>
              <Fact
                label="SIP"
                tone={onOff(reported?.sipEnabled)[0]}
                text={onOff(reported?.sipEnabled)[1]}
              />
              <Fact
                label="Gatekeeper"
                tone={onOff(reported?.gatekeeperEnabled)[0]}
                text={onOff(reported?.gatekeeperEnabled)[1]}
              />
              {reported?.screenLockEnabled != null && (
                <Fact
                  label="Screen lock"
                  tone={onOff(reported.screenLockEnabled)[0]}
                  text={onOff(reported.screenLockEnabled)[1]}
                />
              )}
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">Serial</dt>
                <dd className="text-sm">{reported?.serialNumber ?? "—"}</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-xs text-muted-foreground">Model</dt>
                <dd className="text-sm">{reported?.model ?? "—"}</dd>
              </div>
            </>
          )}
        </dl>
      </CardContent>
    </Card>
  );
}

/**
 * One word for the device list: "Issues" when a fact the checks read is off or updates are
 * overdue, "OK" when all of them are on, else "Unknown". Cheap: from the list payload alone.
 */
export function postureSummary(posture: DevicePostureView | null): Tone {
  if (!posture) return "unknown";
  const reported = posture.reported;
  const since = posture.securityUpdatesPendingSince;
  const overdue =
    since !== null && Date.now() - new Date(since).getTime() > SECURITY_UPDATE_WINDOW_DAYS * DAY_MS;
  const facts = [
    posture.diskEncrypted.value,
    posture.firewallEnabled.value,
    reported?.autoUpdatesEnabled ?? null,
    ...(reported?.platform === "darwin" ? [reported.sipEnabled, reported.gatekeeperEnabled] : []),
  ];
  if (overdue || facts.some((value) => value === false)) return "bad";
  if (reported === null || facts.some((value) => value === null)) return "unknown";
  return "ok";
}

export function PostureBadge({ posture }: { posture: DevicePostureView | null }) {
  const tone = postureSummary(posture);
  const text = tone === "ok" ? "OK" : tone === "bad" ? "Issues" : "Unknown";
  return <Badge variant={TONE_VARIANT[tone]}>{text}</Badge>;
}
