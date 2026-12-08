import type { TenantLockPasskeyPolicy } from "./tenant-lock-config";

const crossDeviceReason =
  "This passkey is on another device, reached by a QR code, and that kind of passkey can't lock your cloud cell yet. Add it on the device that holds it, or use a security key.";

export const BUILT_IN_PASSKEY_DENY: TenantLockPasskeyPolicy["deny"] = [
  {
    attachment: "cross-platform",
    transportsIncludeAny: ["hybrid"],
    reason: crossDeviceReason,
  },
  {
    attachment: "cross-platform",
    transportsIncludeNone: ["usb", "nfc", "ble"],
    reason: crossDeviceReason,
  },
];

export type PasskeyEnrolmentVerdict =
  | { verdict: "denied"; reason: string }
  | { verdict: "untested" }
  | { verdict: "ok" };

export function browserFamily(userAgent: string | null): string | null {
  if (!userAgent) return null;
  if (/Edg\/|EdgA\/|EdgiOS\//.test(userAgent)) return "edge";
  if (/Firefox\/|FxiOS\//.test(userAgent)) return "firefox";
  if (/Chrome\/|CriOS\/|Chromium\//.test(userAgent)) return "chrome";
  if (/Safari\//.test(userAgent)) return "safari";
  return null;
}

function denyMatches(
  entry: TenantLockPasskeyPolicy["deny"][number],
  passkey: { aaguid: string; attachment: string | null; transports: string[] },
  browser: string | null
): boolean {
  if (entry.aaguid && entry.aaguid.toLowerCase() !== passkey.aaguid.toLowerCase()) return false;
  if (entry.attachment && passkey.attachment !== entry.attachment) return false;
  if (
    entry.transportsIncludeAny &&
    !entry.transportsIncludeAny.some((transport) => passkey.transports.includes(transport))
  ) {
    return false;
  }
  if (
    entry.transportsIncludeNone &&
    entry.transportsIncludeNone.some((transport) => passkey.transports.includes(transport))
  ) {
    return false;
  }
  if (entry.browser && (!browser || entry.browser.toLowerCase() !== browser.toLowerCase()))
    return false;
  return true;
}

export function passkeyEnrolmentVerdict(
  passkey: { aaguid: string; attachment: string | null; transports: string[] },
  browser: string | null,
  policy: TenantLockPasskeyPolicy
): PasskeyEnrolmentVerdict {
  for (const entry of [...BUILT_IN_PASSKEY_DENY, ...policy.deny]) {
    if (denyMatches(entry, passkey, browser)) return { verdict: "denied", reason: entry.reason };
  }
  if (browser) {
    const tested = policy.tested.find(
      (entry) =>
        entry.aaguid.toLowerCase() === passkey.aaguid.toLowerCase() &&
        entry.browsers.some((testedBrowser) => testedBrowser.toLowerCase() === browser)
    );
    if (tested) return { verdict: "ok" };
  }
  return { verdict: "untested" };
}
