import { emailCheckCopy, failureCopy } from "./copy";

/** `suggestion` is the address that was probably meant, when a well-known ending is mistyped. */
type EmailCheck = { ok: false; message: string } | { ok: true; suggestion: string | undefined };

const MISTYPED: Partial<Record<string, string>> = {
  "gmial.com": "gmail.com",
  "gamil.com": "gmail.com",
  "gmai.com": "gmail.com",
  "gmal.com": "gmail.com",
  "gnail.com": "gmail.com",
  "gmail.co": "gmail.com",
  "hotmial.com": "hotmail.com",
  "hotmal.com": "hotmail.com",
  "outlok.com": "outlook.com",
  "outloo.com": "outlook.com",
  "yahooo.com": "yahoo.com",
  "yaho.com": "yahoo.com",
  "iclod.com": "icloud.com",
  "icoud.com": "icloud.com",
};

/** The longest address, and the letters before its @, that the server takes (access.ts). */
const LONGEST = 254;
const NAME = /^[\w.!#$%&'*+/=?^{|}~-]+$/;
/**
 * One part of a domain, as a browser's email field takes it. Letters outside a-z are welcome: some
 * browsers show them to the page as they are, others in their xn-- form.
 */
const PART =
  /^[a-z\d\u0080-\u{10ffff}]([a-z\d\u0080-\u{10ffff}-]{0,61}[a-z\d\u0080-\u{10ffff}])?$/iu;
/** Every ending in use is letters only, or the xn-- form of letters outside a-z. */
const ENDING = /^([a-z]{2,}|xn--[a-z\d-]+|\S*[\u0080-\u{10ffff}]\S*)$/iu;

/** Says what is wrong with an address, or what was probably meant. It never leaves the page. */
export function checkEmail(typed: string): EmailCheck {
  const email = typed.trim();
  const at = email.indexOf("@");
  if (!email) return wrong(emailCheckCopy.empty);
  if (email.length > LONGEST) return wrong(failureCopy.invalidEmail);
  if (at < 0) return wrong(emailCheckCopy.noAt);
  if (at === 0) return wrong(emailCheckCopy.noName);
  const domain = email.slice(at + 1);
  if (domain.includes("@")) return wrong(emailCheckCopy.manyAts);
  if (!domain) return wrong(emailCheckCopy.noDomain);

  const parts = domain.split(".");
  const ending = parts.length > 1 ? parts.pop()! : "";
  if (!NAME.test(email.slice(0, at)) || !parts.every((part) => PART.test(part)))
    return wrong(failureCopy.invalidEmail);
  if (!ENDING.test(ending))
    return wrong(
      parts.length === 1 && /^[a-z]?$/i.test(ending)
        ? emailCheckCopy.noEnding
        : emailCheckCopy.wrongEnding
    );

  const meant = probablyMeant(domain.toLowerCase());
  return { ok: true, suggestion: meant && email.slice(0, at + 1) + meant };
}

/**
 * What a submit does. A suggestion holds back the first submit of an address; `held` is the
 * address it held back last, and sending that one again sends it as typed.
 */
export function submitEmail(typed: string, held: string | undefined): "refuse" | "hold" | "send" {
  const check = checkEmail(typed);
  if (!check.ok) return "refuse";
  return check.suggestion && typed !== held ? "hold" : "send";
}

function wrong(message: string): EmailCheck {
  return { ok: false, message };
}

function probablyMeant(domain: string): string | undefined {
  const mistyped = MISTYPED[domain] ?? MISTYPED[domain.replace(/\.(con|cm|vom)$/, ".com")];
  if (mistyped) return mistyped;
  return /\.(con|vom)$/.test(domain) ? domain.replace(/\.(con|vom)$/, ".com") : undefined;
}
