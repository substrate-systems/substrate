/**
 * The one Exomem email template (design README §3.4; boards R28-Emails and
 * R12-Lifecycle). Every Exomem email is these ten slots with different words:
 *
 *  1. sender and subject   2. preheader   3. state band   4. wordmark
 *  5. headline   6. body   7. a note or facts   8. one action
 *  9. small print   10. footer
 *
 * The HTML is 600 px wide on solid grounds in one base scheme: the
 * recipient's scheme on the Exomem site, or dark when that is unknown. Its
 * inline styles and the images it shows first are the base scheme's, so a
 * client that reads only inline styles (Gmail on the web) shows the base. It
 * carries the other scheme in a prefers-color-scheme block (Apple Mail, iOS
 * Mail, Outlook for Mac). Layout is tables with inline styles, because Gmail
 * and Outlook ignore flex and most of <style>. The band and the wordmark are
 * PNGs, because Gmail strips SVG. Every email has a plain-text part with the
 * same words.
 *
 * Colours are the Exomem tokens, read from the one tokens stylesheet
 * (src/lib/exomem/design-tokens.ts). Server only.
 */

import { EXOMEM_SENDER } from "@/lib/exomem-hosted/mail-sender";
import { effectiveExomemTheme, type ExomemThemeChoice } from "@/lib/exomem/theme";

import { exomemTokens, type ExomemTokenMap } from "@/lib/exomem/design-tokens";
import { exomemPublicBaseUrlFromEnv } from "@/lib/exomem-hosted/public-origin";
import { productPageUrl } from "@/lib/exomem/product-site";

/** The account's state, as the web in slot 3 shows it (R28 "The band follows the account"). */
export const EXOMEM_EMAIL_BANDS = ["arrive", "live", "readonly", "kept", "fading", "gone"] as const;

export type ExomemEmailBand = (typeof EXOMEM_EMAIL_BANDS)[number];

/** The two colour schemes of the CSS specification, which the site's two themes are. */
export const EXOMEM_EMAIL_SCHEMES = ["dark", "light"] as const;

export type ExomemEmailScheme = (typeof EXOMEM_EMAIL_SCHEMES)[number];

/** A scheme as a request or a row gives it: "dark" or "light", and anything else `null`. */
export function exomemEmailScheme(value: unknown): ExomemEmailScheme | null {
  return EXOMEM_EMAIL_SCHEMES.find((scheme) => scheme === value) ?? null;
}

function otherScheme(scheme: ExomemEmailScheme): ExomemEmailScheme {
  return scheme === "dark" ? "light" : "dark";
}

/**
 * The media query that turns an email to this scheme, when its base is the
 * other one. The dev preview rewrites it to show both versions side by side;
 * a real client decides it by preference.
 */
export function exomemEmailSchemeQuery(scheme: ExomemEmailScheme): string {
  return `(prefers-color-scheme: ${scheme})`;
}

/** Where the state bands and the wordmark are served, under the public base URL: the brand kit's email folder. */
export const EXOMEM_EMAIL_ASSET_PATH = "/evermatter/email";

export function exomemEmailBandFile(band: ExomemEmailBand, scheme: ExomemEmailScheme): string {
  return `band-${band}-${scheme}.png`;
}

function exomemEmailWordmarkFile(scheme: ExomemEmailScheme): string {
  return `wordmark-${scheme}.png`;
}

/** The wordmark's drawn size in CSS pixels: half the kit PNG's 399 × 48 pixels, so it is sharp at 2x. */
const EXOMEM_EMAIL_WORDMARK = { width: 199.5, height: 24 } as const;

export type ExomemEmailFact = {
  label: string;
  value: string;
  /** A replaced value shown struck through before the value (a usual price). */
  struck?: string;
};

export type ExomemEmailSlots = {
  /**
   * Not a slot: the scheme the inline styles and the first images take, the
   * recipient's on the Exomem site. The other scheme applies through the
   * media block. `null` is dark: no scheme is recorded.
   */
  base: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
  /** Slot 1: "Evermatter", or "<name> via Evermatter" when a person sent it. */
  sentBy?: { personName: string } | null;
  /** Slot 1: 45 characters or fewer, except named friend invitations (design.md). */
  subject: string;
  /** Slot 2: the one fact that matters next. Empty leaves the client's own preview. */
  preheader: string;
  band: ExomemEmailBand;
  /** Slot 5: six words or fewer; names the state. */
  headline: string;
  /**
   * Slot 5b: a one-time code shown as its own field under the headline, as
   * selectable text in its own cell so one tap or double-click takes only the code.
   */
  code?: { label: string; value: string } | null;
  /**
   * The email is dark unless the reader's mail client says it shows light: dark
   * inline styles and images, which every client shows whole and which no
   * client's own dark mode breaks, and the light scheme, images included, in the
   * prefers-color-scheme block for the clients that read it (Apple Mail, iOS
   * Mail, Outlook for Mac). Overrides `base` and `themeChoice`.
   */
  followReader?: boolean;
  /** Slot 6: one or two short paragraphs. */
  body: readonly string[];
  /**
   * Slot 7: a person's own words with their name, or label/value rows, never
   * both. The exception is the friend and covered invitations, emails 09 and
   * 10: R28 draws each with the inviter's note and the price rows under it, so
   * there a note may carry rows (design.md, "Friend invitations").
   */
  detail?:
    | { kind: "note"; text: string; author: string; rows?: readonly ExomemEmailFact[] }
    | { kind: "facts"; rows: readonly ExomemEmailFact[] }
    /** A list of changes, each its title (none on an older note) over its sentence: the monthly digest. */
    | { kind: "items"; items: readonly { title: string | null; text: string }[] }
    | null;
  /** Slot 8: one button, and at most one text link beside it. */
  action?: {
    label: string;
    url: string;
    link?: { label: string; url: string } | null;
  } | null;
  /** Slot 9: every time limit, and what happens if the reader ignores it. */
  smallPrint: string;
};

export type RenderedExomemEmail = {
  subject: string;
  htmlContent: string;
  textContent: string;
  /** The sender's display name for this email. */
  senderName: string;
};

const FOOTER = "Evermatter by Substrate Systems";
// The product name every Cloud email is sent as; mail-sender.ts holds it with the address.
const SENDER = EXOMEM_SENDER.senderName;
// Computed per email, not at import, so the configured origin is read when the email renders.
const wordmarkUrl = (): string => productPageUrl("/exomem");

// The board's delivery note: web fonts often don't load in mail, so IBM Plex
// Mono falls back to Menlo or Consolas, and Inter to Helvetica or Arial.
const MONO = "'IBM Plex Mono', Menlo, Consolas, monospace";
const SANS = "Inter, Helvetica, Arial, sans-serif";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const MAX_SENDER_NAME = 60;

/**
 * A person's name as a sender display name: "<name> via Evermatter". Control and
 * format characters (line breaks, bidi overrides) and the characters that
 * delimit an address header are dropped, whitespace collapses, and the name
 * is cut to 60 characters. An empty result sends as the product name alone.
 */
export function exomemSenderName(personName: string | null | undefined): string {
  // A format check on one header field, not a reading of what the name means.
  const cleaned = (personName ?? "")
    .replace(/[\p{Cc}\p{Cf}"<>@,;:\\]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const name = [...cleaned].slice(0, MAX_SENDER_NAME).join("").trim();
  return name ? `${name} via ${SENDER}` : SENDER;
}

type TokenName = keyof ExomemTokenMap & `--${string}`;

/**
 * Each colour role in the template: the CSS property it sets and the token it
 * takes in each scheme. The light tokens follow the board's light cards
 * (R28 "Light inboxes"): small print and labels there are the light
 * --fg-secondary, where dark uses --fg-muted.
 */
const ROLES = {
  frame: { property: "background-color", dark: "--bg-frame", light: "--bg-frame" },
  card: { property: "background-color", dark: "--bg-base", light: "--bg-base" },
  cardBorder: { property: "border-color", dark: "--exo-border-card", light: "--exo-border-card" },
  primary: { property: "color", dark: "--fg-primary", light: "--fg-primary" },
  body: { property: "color", dark: "--fg-body", light: "--fg-body" },
  quiet: { property: "color", dark: "--fg-muted", light: "--fg-secondary" },
  noteRule: { property: "border-left-color", dark: "--exo-amber", light: "--exo-amber" },
  rowRule: { property: "border-bottom-color", dark: "--exo-rule", light: "--exo-rule" },
  footerRule: { property: "border-top-color", dark: "--exo-rule", light: "--exo-rule" },
  footer: { property: "color", dark: "--fg-footer", light: "--fg-footer" },
  buttonFill: { property: "background-color", dark: "--fg-primary", light: "--fg-primary" },
  buttonText: { property: "color", dark: "--bg-base", light: "--bg-base" },
  // The fill's own colour as an edge: invisible in both schemes, and the outline an
  // inverting client (Gmail's apps) keeps when it lightens the edge but not the fill.
  buttonEdge: { property: "border-color", dark: "--fg-primary", light: "--fg-primary" },
  field: { property: "background-color", dark: "--bg-elevated", light: "--bg-elevated" },
  fieldBorder: { property: "border-color", dark: "--exo-border-card", light: "--exo-border-card" },
} as const satisfies Record<string, { property: string; dark: TokenName; light: TokenName }>;

type Role = keyof typeof ROLES;

function roleClass(role: Role): string {
  return `x-${role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

type Palette = { dark: ExomemTokenMap; light: ExomemTokenMap };

function token(tokens: ExomemTokenMap, name: string): string {
  const value = tokens[name];
  if (!value) throw new Error(`exomem email: no token ${name}`);
  return value;
}

/** class="…" plus the base scheme's inline declarations for a set of roles. */
function paint(
  palette: Palette,
  base: ExomemEmailScheme,
  roles: readonly Role[]
): { cls: string; css: string } {
  return {
    cls: roles.map(roleClass).join(" "),
    css: roles
      .map((role) => `${ROLES[role].property}: ${token(palette[base], ROLES[role][base])};`)
      .join(" "),
  };
}

/** The rules that turn a base-scheme email to the other scheme: every role, and the image twins. */
function otherSchemeRules(palette: Palette, base: ExomemEmailScheme): string {
  const other = otherScheme(base);
  const rules = (Object.keys(ROLES) as Role[]).map(
    (role) =>
      `.${roleClass(role)} { ${ROLES[role].property}: ${token(palette[other], ROLES[role][other])} !important; }`
  );
  rules.push(`.x-img-${base} { display: none !important; }`);
  rules.push(
    `.x-img-${other} { display: block !important; max-height: none !important; overflow: visible !important; }`
  );
  return rules.join("\n    ");
}

/**
 * The base scheme's image, shown by default, and its twin in the other
 * scheme, hidden until the other scheme's block applies. Outlook for Windows
 * never sees the twin.
 */
function schemeImages(
  assetBaseUrl: string,
  base: ExomemEmailScheme,
  files: Record<ExomemEmailScheme, string>,
  attributes: { width: number; height: number; alt: string; style: string },
  linkUrl: string,
  alternate = true
): string {
  const other = otherScheme(base);
  const img = (scheme: ExomemEmailScheme) =>
    `<a href="${escapeHtml(linkUrl)}" style="display: block; text-decoration: none;"><img src="${escapeHtml(`${assetBaseUrl}${EXOMEM_EMAIL_ASSET_PATH}/${files[scheme]}`)}" width="${attributes.width}" height="${attributes.height}" alt="${escapeHtml(attributes.alt)}" style="${attributes.style}"></a>`;
  return (
    `<div class="x-img-${base}">${img(base)}</div>` +
    (alternate
      ? `<!--[if !mso]><!--><div class="x-img-${other}" style="display: none; max-height: 0; overflow: hidden; mso-hide: all;">${img(other)}</div><!--<![endif]-->`
      : "")
  );
}

/** The label/value rows of slot 7, alone or under a note. */
function factRowsOf(slots: ExomemEmailSlots): readonly ExomemEmailFact[] {
  const detail = slots.detail;
  return detail && detail.kind !== "items" ? (detail.rows ?? []) : [];
}

function textPart(slots: ExomemEmailSlots): string {
  const blocks: string[] = [slots.headline];
  if (slots.code) blocks.push(`${slots.code.label}: ${slots.code.value}`);
  blocks.push(...slots.body);
  const detail = slots.detail;
  if (detail?.kind === "note") blocks.push(`“${detail.text}”\n${detail.author}`);
  if (detail?.kind === "items") {
    blocks.push(
      detail.items
        .map((item) => (item.title ? `${item.title}\n${item.text}` : item.text))
        .join("\n\n")
    );
  }
  const facts = factRowsOf(slots);
  if (facts.length > 0) {
    blocks.push(
      facts
        .map((row) =>
          row.struck
            ? `${row.label}: ${row.value}, instead of ${row.struck}`
            : `${row.label}: ${row.value}`
        )
        .join("\n")
    );
  }
  if (slots.action) {
    const lines = [`${slots.action.label}: ${slots.action.url}`];
    if (slots.action.link) lines.push(`${slots.action.link.label}: ${slots.action.link.url}`);
    blocks.push(lines.join("\n"));
  }
  if (slots.smallPrint) blocks.push(slots.smallPrint);
  blocks.push(FOOTER);
  return blocks.join("\n\n");
}

// Enough invisible filler (combining grapheme joiner, zero-width non-joiner,
// no-break space) that a client's preview shows the preheader alone, not the
// start of the body after it.
const PREHEADER_FILLER = "\u034f\u200c\u00a0".repeat(60);

/**
 * Renders the ten slots as one HTML part and one plain-text part, on the base
 * scheme with the other scheme in its media block. The band and the wordmark
 * load from the configured public base URL.
 */
export function renderExomemEmail(slots: ExomemEmailSlots): RenderedExomemEmail {
  const followReader = slots.followReader === true;
  const automatic =
    followReader || (slots.themeChoice !== "light" && slots.themeChoice !== "dark");
  const scheme: ExomemEmailScheme = followReader
    ? "dark"
    : effectiveExomemTheme(slots.themeChoice ?? "auto", slots.base === "light");
  const other = otherScheme(scheme);
  const palette = exomemTokens();
  const assetBaseUrl = exomemPublicBaseUrlFromEnv();
  const p = (...roles: Role[]) => paint(palette, scheme, roles);
  const schemes = automatic ? `${scheme} ${other}` : scheme;
  const schemeBlock = automatic
    ? `@media ${exomemEmailSchemeQuery(other)} {\n    ${otherSchemeRules(palette, scheme)}\n  }`
    : "";

  const frame = p("frame");
  const card = p("card", "cardBorder", "primary");
  const headline = p("primary");
  const body = p("body");
  const quiet = p("quiet");

  const rows: string[] = [];
  const row = (content: string, style = "", cls = "") =>
    rows.push(
      `<tr><td${cls ? ` class="${cls}"` : ""} style="padding: 0 0 16px 0; overflow-wrap: anywhere; word-break: break-word; ${style}">${content}</td></tr>`
    );

  row(
    schemeImages(
      assetBaseUrl,
      scheme,
      { dark: exomemEmailWordmarkFile("dark"), light: exomemEmailWordmarkFile("light") },
      {
        // HTML size attributes are whole pixels, and Outlook sizes images from them; the style keeps the exact half-pixel size.
        width: Math.round(EXOMEM_EMAIL_WORDMARK.width),
        height: Math.round(EXOMEM_EMAIL_WORDMARK.height),
        alt: "Evermatter",
        style: `display: block; border: 0; width: ${EXOMEM_EMAIL_WORDMARK.width}px; height: ${EXOMEM_EMAIL_WORDMARK.height}px;`,
      },
      wordmarkUrl(),
      automatic
    ),
    "line-height: 0; font-size: 0;"
  );
  if (slots.headline) row(
    escapeHtml(slots.headline),
    `font-family: ${MONO}; font-weight: 500; font-size: 24px; letter-spacing: -0.02em; line-height: 1.25; ${headline.css}`,
    `${headline.cls} x-headline`
  );
  if (slots.code) {
    const field = p("field", "fieldBorder");
    const value = p("primary");
    // Letter spacing, not spaces, separates the digits, so a copy is the six digits alone.
    // The left padding equals the spacing the last digit carries, so the code sits centred.
    row(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="${field.cls}" style="table-layout: fixed; border: 1px solid; border-collapse: separate; border-radius: ${token(palette[scheme], "--r-card")}; ${field.css}">` +
        `<tr><td align="center" style="padding: 16px 12px 18px 12px;">` +
        `<div class="${quiet.cls}" style="font-family: ${MONO}; font-size: 13px; line-height: 18px; ${quiet.css}">${escapeHtml(slots.code.label)}</div>` +
        `<div class="x-code ${value.cls}" style="padding: 6px 0 0 10px; font-family: ${MONO}; font-size: 36px; line-height: 44px; font-weight: 500; letter-spacing: 10px; -webkit-user-select: all; user-select: all; ${value.css}">${escapeHtml(slots.code.value)}</div>` +
        `</td></tr></table>`,
      "padding-bottom: 20px;"
    );
  }
  for (const paragraph of slots.body) {
    row(
      escapeHtml(paragraph),
      `font-family: ${SANS}; font-size: 15px; line-height: 1.6; ${body.css}`,
      body.cls
    );
  }

  const detail = slots.detail;
  if (detail?.kind === "note") {
    const rule = p("noteRule");
    const text = p("primary");
    row(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout: fixed;"><tr><td class="${rule.cls}" style="border-left: 2px solid; ${rule.css} padding: 2px 0 2px 16px; overflow-wrap: anywhere; word-break: break-word;">` +
        `<div class="${text.cls}" style="font-family: ${SANS}; font-size: 15px; line-height: 1.6; ${text.css}">“${escapeHtml(detail.text)}”</div>` +
        `<div class="${quiet.cls}" style="padding-top: 6px; font-family: ${MONO}; font-size: 13px; ${quiet.css}">${escapeHtml(detail.author)}</div>` +
        `</td></tr></table>`
    );
  }
  if (detail?.kind === "items") {
    const title = p("primary");
    const text = p("body");
    const rule = p("rowRule");
    const itemRows = detail.items
      .map((item, index) => {
        const last = index === detail.items.length - 1;
        const divider = last ? "" : `border-bottom: 1px solid; ${rule.css}`;
        const heading = item.title
          ? `<div class="${title.cls}" style="font-family: ${MONO}; font-size: 15px; font-weight: 500; line-height: 1.4; ${title.css}">${escapeHtml(item.title)}</div>`
          : "";
        return (
          `<tr><td class="${last ? text.cls : `${text.cls} ${rule.cls}`}" style="padding: 14px 0; overflow-wrap: anywhere; word-break: break-word; ${divider}">` +
          heading +
          `<div class="${text.cls}" style="${item.title ? "padding-top: 4px; " : ""}font-family: ${SANS}; font-size: 15px; line-height: 1.6; ${text.css}">${escapeHtml(item.text)}</div>` +
          `</td></tr>`
        );
      })
      .join("");
    row(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout: fixed;">${itemRows}</table>`
    );
  }
  const facts = factRowsOf(slots);
  if (facts.length > 0) {
    const box = p("cardBorder");
    const rule = p("rowRule");
    const value = p("primary");
    const factRows = facts
      .map((fact, index) => {
        const last = index === facts.length - 1;
        const divider = last ? "" : `border-bottom: 1px solid; ${rule.css}`;
        const struck = fact.struck
          ? `<span class="${quiet.cls}" style="${quiet.css} text-decoration: line-through; padding-right: 10px;">${escapeHtml(fact.struck)}</span>`
          : "";
        return (
          `<tr>` +
          `<td class="x-fact-label ${quiet.cls}${last ? "" : ` ${rule.cls}`}" style="padding: 10px 16px 10px 0; font-family: ${MONO}; font-size: 13px; overflow-wrap: anywhere; word-break: break-word; ${quiet.css} ${divider}" valign="top">${escapeHtml(fact.label)}</td>` +
          `<td class="x-fact-value ${value.cls}${last ? "" : ` ${rule.cls}`}" style="padding: 10px 0; font-family: ${MONO}; font-size: 13px; text-align: right; overflow-wrap: anywhere; word-break: break-word; ${value.css} ${divider}" align="right" valign="top">${struck}${escapeHtml(fact.value)}</td>` +
          `</tr>`
        );
      })
      .join("");
    row(
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="${box.cls}" style="table-layout: fixed; border: 1px solid; ${box.css} border-collapse: separate; border-radius: ${token(palette[scheme], "--r-card")};">` +
        `<tr><td style="padding: 4px 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout: fixed;">${factRows}</table></td></tr></table>`
    );
  }

  if (slots.action) {
    const fill = p("buttonFill", "buttonEdge");
    const label = p("buttonText");
    const link = p("primary");
    const radius = token(palette[scheme], "--r-ctl");
    const textLink = slots.action.link
      ? `<td class="x-aside" style="padding-left: 18px;"><a class="x-text-link ${link.cls}" href="${escapeHtml(slots.action.link.url)}" style="font-family: ${MONO}; font-size: 13px; line-height: 18px; text-decoration: underline; ${link.css}">${escapeHtml(slots.action.link.label)}</a></td>`
      : "";
    row(
      `<table role="presentation" class="x-action" cellpadding="0" cellspacing="0" border="0"><tr>` +
        `<td class="${fill.cls}" align="center" style="border: 1px solid; ${fill.css} border-radius: ${radius}; mso-padding-alt: 13px 20px; text-align: center;">` +
        `<a class="${label.cls}" href="${escapeHtml(slots.action.url)}" style="display: block; box-sizing: border-box; max-width: 100%; padding: 13px 20px; text-align: center; font-family: ${MONO}; font-size: 14px; line-height: 18px; font-weight: 500; text-decoration: none; overflow-wrap: anywhere; word-break: break-word; border-radius: ${radius}; ${label.css}">${escapeHtml(slots.action.label)}</a>` +
        `</td>${textLink}</tr></table>`,
      "padding-top: 6px;"
    );
  }

  if (slots.smallPrint) {
    row(
      escapeHtml(slots.smallPrint),
      `font-family: ${SANS}; font-size: 13px; line-height: 1.55; ${quiet.css}`,
      quiet.cls
    );
  }

  const footer = p("footer", "footerRule");
  rows.push(
    `<tr><td class="${footer.cls}" style="border-top: 1px solid; ${footer.css} padding-top: 14px; font-family: ${MONO}; font-size: 13px; overflow-wrap: anywhere; word-break: break-word;">${FOOTER}</td></tr>`
  );

  const cardRadius = token(palette[scheme], "--r-pop");
  const band = schemeImages(
    assetBaseUrl,
    scheme,
    {
      dark: exomemEmailBandFile(slots.band, "dark"),
      light: exomemEmailBandFile(slots.band, "light"),
    },
    {
      width: 600,
      height: 120,
      alt: "",
      style: "display: block; border: 0; width: 100%; max-width: 600px; height: auto;",
    },
    slots.action?.url ?? wordmarkUrl(),
    automatic
  );

  const htmlContent = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
  <meta name="color-scheme" content="${schemes}">
  <meta name="supported-color-schemes" content="${schemes}">
  <title>${escapeHtml(slots.subject)}</title>
  <style>
  :root { color-scheme: ${schemes}; supported-color-schemes: ${schemes}; }
  body { margin: 0; padding: 0; }
  a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }
  ${schemeBlock}
  @media (max-width: 480px) {
    .x-frame-pad { padding: 0 !important; }
    .x-card, .x-band { border-radius: 0 !important; }
    .x-pad { padding: 22px 22px 30px 22px !important; }
    .x-code { font-size: 32px !important; letter-spacing: 8px !important; padding-left: 8px !important; }
    .x-headline { font-size: 22px !important; }
    .x-action { width: 100% !important; }
    .x-action td { display: block !important; }
    .x-aside { padding: 12px 0 0 0 !important; }
    .x-text-link { display: block !important; padding: 13px 0 !important; }
    .x-fact-label { display: block !important; padding: 10px 0 4px !important; border-bottom: 0 !important; }
    .x-fact-value { display: block !important; padding: 0 0 10px !important; text-align: left !important; }
  }
  </style>
</head>
<body class="${frame.cls}" style="margin: 0; padding: 0; ${frame.css}">
  ${slots.preheader ? `<div style="display: none; font-size: 1px; line-height: 1px; max-height: 0; max-width: 0; opacity: 0; overflow: hidden; mso-hide: all;">${escapeHtml(slots.preheader)}${PREHEADER_FILLER}</div>` : ""}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="${frame.cls}" style="${frame.css}">
    <tr>
      <td class="x-frame-pad" align="center" style="padding: 32px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="${card.cls}" style="width: 100%; max-width: 600px; table-layout: fixed; border: 1px solid; border-collapse: separate; border-radius: ${cardRadius}; ${card.css}">
          <tr><td class="x-band" style="padding: 0; line-height: 0; font-size: 0; border-radius: ${cardRadius} ${cardRadius} 0 0; overflow: hidden;">${band}</td></tr>
          <tr>
            <td class="x-pad" style="padding: 26px 40px 34px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="table-layout: fixed;">
                ${rows.join("\n                ")}
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return {
    subject: slots.subject,
    htmlContent,
    textContent: textPart(slots),
    senderName: slots.sentBy ? exomemSenderName(slots.sentBy.personName) : SENDER,
  };
}
