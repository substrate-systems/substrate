import {
  originLabel,
  SERIES_FILE,
  type ImportSeries,
  type UploadBrowserFamily,
  type UploadDeviceFamily,
  type UploadOrigin,
} from "../exomem/cloud-filing-contract";
import type { ImportFile } from "./cloud-import-browser";
import type { ImportSelection } from "./cloud-import-selection";

/** The parts of `navigator` that name the uploading device and browser. */
export type BrowserIdentity = {
  userAgent: string;
  maxTouchPoints?: number;
  /** User-Agent Client Hints, low entropy only; Safari and Firefox do not offer them. */
  userAgentData?: { mobile: boolean; platform: string; brands: { brand: string }[] };
};

// The tokens below are vendor-fixed product names in Client Hints brands and User-Agent strings.
// They map onto the contract's closed families; anything unmatched is `other`. A full
// user-agent parser would add a dependency to choose among five values.
const DESKTOP_PLATFORMS = ["Windows", "macOS", "Linux", "Chrome OS"];

function appleMobileFamily(identity: BrowserIdentity): "phone" | "tablet" | null {
  const ua = identity.userAgent;
  if (/iPhone|iPod/.test(ua)) return "phone";
  // iPadOS Safari presents itself as a Mac when it requests the desktop site.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && (identity.maxTouchPoints ?? 0) > 1))
    return "tablet";
  return null;
}

function android(identity: BrowserIdentity): boolean {
  return identity.userAgentData?.platform === "Android" || /\bAndroid\b/.test(identity.userAgent);
}

function deviceFamily(identity: BrowserIdentity): UploadDeviceFamily {
  const hints = identity.userAgentData;
  if (hints?.mobile) return "phone";
  if (hints?.platform === "Android") return "tablet";
  if (hints && DESKTOP_PLATFORMS.includes(hints.platform)) return "desktop";
  const apple = appleMobileFamily(identity);
  if (apple) return apple;
  const ua = identity.userAgent;
  if (android(identity)) return /Mobile/.test(ua) ? "phone" : "tablet";
  if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return "desktop";
  return "other";
}

function browserFamily(identity: BrowserIdentity): UploadBrowserFamily {
  const brands = identity.userAgentData?.brands.map(({ brand }) => brand) ?? [];
  if (brands.includes("Microsoft Edge")) return "edge";
  if (brands.includes("Google Chrome")) return "chrome";
  // A Chromium brand without Chrome's or Edge's is another vendor's browser.
  if (brands.includes("Chromium")) return "other";
  const ua = identity.userAgent;
  if (/Edg(e|A|iOS)?\//.test(ua)) return "edge";
  if (/Firefox\/|FxiOS\//.test(ua)) return "firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "chrome";
  if (/Version\/[\d.]+.*Safari\//.test(ua)) return "safari";
  return "other";
}

/** Whether the browser can open a directory and return relative file paths. */
export function supportsDirectoryPicker(
  identity: BrowserIdentity,
  exposesPicker: boolean,
  supportsSidewaysWritingMode = false
): boolean {
  if (!exposesPicker) return false;
  const ua = identity.userAgent;
  // Some mobile engines expose the input property before the picker works. The patterns
  // read only their version tokens. WebKit 271705 was fixed in iOS and iPadOS 18.4.
  if (appleMobileFamily(identity)) {
    const version = ua.match(/\b(?:CPU (?:iPhone )?OS|iPhone OS) (\d+)_(\d+)/);
    // Desktop mode can mask the OS version. WebKit shipped sideways-rl and the
    // mobile directory picker in the same Safari 18.4 release.
    if (!version) return supportsSidewaysWritingMode;
    const major = Number(version[1]);
    return major > 18 || (major === 18 && Number(version[2]) >= 4);
  }
  if (android(identity)) {
    // Firefox 142 returns relative paths (Mozilla 1973726). Chromium 132 has the
    // directory picker and path fixes (Chromium 376834374 and 377716464).
    const firefox = ua.match(/\bFirefox\/(\d+)/);
    return firefox ? Number(firefox[1]) >= 142 : Number(ua.match(/\bChrome\/(\d+)/)?.[1]) >= 132;
  }
  return true;
}

/**
 * The origin the series file states: the person's optional words, as the cell keeps them, and
 * the coarse families.
 */
export function uploadOrigin(identity: BrowserIdentity, label: string): UploadOrigin {
  const words = originLabel(label);
  return {
    ...(words ? { label: words } : {}),
    device_family: deviceFamily(identity),
    browser_family: browserFamily(identity),
  };
}

/** The archive entries every upload adds beside the person's files: its one series file. */
export const SERIES_ENTRIES = 1;

/**
 * The archive's members: the series file first, then the selection. The series file asks the
 * cell to file the import, names the collection of a single folder or zip, and states the
 * origin. Without such a name the cell names the collection after the import.
 */
export function importArchive(
  selection: ImportSelection,
  collection: string | null,
  origin: UploadOrigin
): ImportFile[] {
  const series: ImportSeries = {
    ...(collection ? { label: collection } : {}),
    paths: selection.files.map(({ path }) => path),
    filing: "cell",
    origin,
  };
  const file = new File([JSON.stringify(series)], SERIES_FILE, { type: "application/json" });
  return [{ path: SERIES_FILE, file, reserved: true }, ...selection.files];
}
