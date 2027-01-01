import type { SummaryPoint } from "../../reading/Opening";

/**
 * The terms in everyday words: a summary beside the title and a line over each section. None of
 * it is the agreement, and each line says no more than the section under it: read it again when
 * you change that section.
 */
export const TERMS_SUMMARY: readonly SummaryPoint[] = [
  { picture: "calendar", title: "Monthly", detail: "Cancel any time" },
  { picture: "glass", title: "30 days to export", detail: "after you cancel" },
  { picture: "key", title: "Yours", detail: "What is yours stays yours" },
  { picture: "adult", title: "18 or older", detail: "An account is personal" },
];

export const GIST = {
  eligibility: "You need an email address, and you must be 18 or older.",
  service:
    "We run a private knowledge store for you. We work with care, but promise no fixed uptime.",
  yourData: "What is yours stays yours. We may only handle it to run and protect the service, and to send it where you ask.",
  savedContent: "When you ask us to save a link, make sure you may keep what is behind it.",
  acceptableUse: "Do not break the law, harm people, or try to get around the limits.",
  notices: "A person reads every report and decides. We use no automated tools for that.",
  contactPoints: "One address, read by a person, in Estonian and English.",
  subscription:
    "Monthly. If you cancel, you can still read and export your data for 30 days. After that it is deleted.",
  intellectualProperty: "Your content stays yours. Our name, site and service stay ours.",
  liability:
    "Provided as available. What we can owe you is limited to what you paid in the 12 months before, and your rights as a consumer stay.",
  termination:
    "You can leave by cancelling or by deleting your account. Estonian law applies, and your rights as a consumer stay.",
} as const;
