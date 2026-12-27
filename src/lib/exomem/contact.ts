/**
 * The address people write to, in its two halves. The public pages show it through
 * `ContactAddress`, and never send it in one piece: programs that collect addresses read the
 * page's code, people read the page.
 */
export const CONTACT = { name: "founder", host: "substratesystems.io" } as const;
