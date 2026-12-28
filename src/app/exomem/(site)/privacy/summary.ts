import type { SummaryPoint } from "../../reading/Opening";
import { isMechanismInForce, type MechanismId } from "./claims";

/**
 * The privacy page in everyday words: a summary beside its title, a line over each section, and
 * the providers as a table. None of it is the policy. Each line says no more than the section
 * under it, and a line that shortens a claim of claims.ts shows only while the mechanisms of that
 * claim are in force: read it again when you change either.
 */
type Short<T> = { says: T; restsOn?: readonly MechanismId[] };

const inForce = ({ restsOn = [] }: Short<unknown>) => restsOn.every(isMechanismInForce);

/**
 * The summary beside the title. `exportOffered` is the page's own reading of the export switch,
 * so the summary and the section on retention offer an export together or not at all.
 */
export function privacySummary(exportOffered: boolean): SummaryPoint[] {
  const points: readonly Short<SummaryPoint>[] = [
    {
      says: { picture: "house", title: "Your own space", detail: "No other account can reach it" },
      restsOn: ["cell-isolation"],
    },
    {
      says: {
        picture: "lock",
        title: "Encrypted at rest",
        detail: "but not end-to-end: we hold the keys",
      },
      restsOn: ["encryption-at-rest", "plaintext-serving", "operator-key-custody"],
    },
    {
      says: {
        picture: "cap",
        title: "We never train AI on it",
        detail: "Your AI app has its own terms",
      },
    },
    {
      says: {
        picture: "out",
        title: "Yours to take",
        detail:
          exportOffered && isMechanismInForce("owner-export")
            ? "Export it, or delete your account"
            : "Delete your account any time",
      },
      restsOn: ["verified-deletion"],
    },
  ];
  return points.filter(inForce).map(({ says }) => says);
}

const GISTS = {
  data: {
    says: "Your email, what you save and search for, what you write to support, and the technical and billing records that we need.",
  },
  peopleNamed: {
    says: "If something you save names another person, we keep it in your private account and do not publish it. They can ask us to erase it.",
  },
  purposes: {
    says: "We use your data to run the service for you, to keep it safe, and to meet our legal duties.",
  },
  boundary: {
    says: "Encrypted at rest, and in a space of its own. Not end-to-end encrypted: we hold the keys, so we could deliberately read it.",
    restsOn: ["cell-isolation", "encryption-at-rest", "plaintext-serving", "operator-key-custody"],
  },
  providers: {
    says: "Each AI app you connect follows its own terms, and so do Soundiiz, when you turn it on and send it a playlist, and ListenBrainz, when you connect it. The companies below help us run Evermatter.",
  },
  retention: {
    says: "We keep your content while your account is active. When you delete the account, the content goes; stored originals and backup copies expire later. We may keep a few records, such as billing.",
    restsOn: ["verified-deletion", "backup-copy-expiry", "media-store-deletion"],
  },
  monthlyEmail: {
    says: "At most one email a month, about what is new. You can turn it off.",
  },
  rights: {
    says: "You can ask to see your data, correct it, take it with you, or have it erased.",
  },
  changes: {
    says: "The date at the top changes with the page, and we tell you about a change that matters.",
  },
} as const satisfies Record<string, Short<string>>;

/** The everyday line over a section; none while a mechanism that it rests on is not in force. */
export function gist(section: keyof typeof GISTS): string | undefined {
  const line: Short<string> = GISTS[section];
  return inForce(line) ? line.says : undefined;
}

/** The providers that help to run the service, what each one does, and where when the text says where. */
export const PROVIDERS: readonly { name: string; does: string; where?: string }[] = [
  { name: "Vercel", does: "The website, sign-in, the account service, and what Home shows you" },
  {
    name: "Hetzner",
    does: "The servers, their storage and the account database",
    where: "Germany",
  },
  {
    name: "Backblaze",
    does: "Backups, imports, exports and stored originals",
    where: "US and EU",
  },
  { name: "Cloudflare", does: "DNS and the check against bots" },
  { name: "Brevo", does: "The emails we send you" },
  { name: "Paddle", does: "Payment, as the merchant of record" },
  { name: "PostHog", does: "Filtered statistics of the public site, with Vercel" },
];
