// Home's Instructions section: each assistant's Copy hands over the whole text the
// Evermatter guide asks for at the saved level, not only the level's block.

import { expect } from "@playwright/test";
import { fieldsFor, ASSISTANTS } from "../../src/app/exomem/home/assistant-instructions";
import { connectApp, createOwner, signIn, test } from "./seed";

test("each assistant's Copy hands over its whole paste, and Add another app links to it", async ({
  page,
}) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page.context(), owner);
  await page.goto("/exomem/home");

  const section = page.locator("section#instructions");
  const claude = ASSISTANTS.find((assistant) => assistant.id === "claude-ai")!;
  // No saved level: chat apps get Evermatter's default, which the row names.
  await expect(section.getByText(/Settings → Profile .* · Maximal · default$/)).toBeVisible();
  await section.getByRole("button", { name: "Copy the Claude instructions" }).click();
  await expect(
    section.getByRole("button", { name: "Copied: the Claude instructions" })
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    fieldsFor(claude, "maximal")[0]
  );

  await page.getByRole("button", { name: "Set up" }).click();
  await page.getByRole("link", { name: "Instructions for each app" }).click();
  await expect(page).toHaveURL(/#instructions$/);
});
