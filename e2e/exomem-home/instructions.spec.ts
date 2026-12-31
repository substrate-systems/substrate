// Home's Instructions section: each assistant's Copy hands over the whole text the
// Evermatter guide asks for at the saved level, not only the level's block.

import { expect } from "@playwright/test";
import { ASSISTANTS, pasteFor } from "../../src/app/exomem/home/assistant-instructions";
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
  // No saved level: chat apps get the level that the memory server answers.
  await expect(section.getByText(/Settings → Profile .* · Maximal$/)).toBeVisible();
  await section.getByRole("button", { name: "Copy the Claude instructions" }).click();
  await expect(
    section.getByRole("button", { name: "Copied: the Claude instructions" })
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    pasteFor(claude, "maximal").text
  );

  // ChatGPT has one field: one Copy, and what only a longer field holds waits behind a question.
  const chatgpt = ASSISTANTS.find((assistant) => assistant.id === "chatgpt")!;
  await expect(section.getByText(/→ ChatGPT instructions, then “Save” · Maximal$/)).toBeVisible();
  await expect(section.getByText(/^On a phone · .* → Custom Instructions$/)).toBeVisible();
  await expect(
    section.getByText(
      "On Free and Go, this text leaves out the rules for your skills, facts from your work and files that you give it."
    )
  ).toBeVisible();
  await expect(section.getByText(/Field \d of/)).toHaveCount(0);
  await section.getByRole("button", { name: "Copy the ChatGPT instructions" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(pasteFor(chatgpt, "maximal").text);
  const more = section.getByRole("button", { name: "Copy more ChatGPT instructions" });
  await expect(more).toHaveCount(0);
  await section.getByRole("button", { name: "On ChatGPT Plus or higher, add this too" }).click();
  await more.click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(pasteFor(chatgpt, "maximal").more);

  await page.getByRole("button", { name: "Set up" }).click();
  await page.getByRole("link", { name: "Instructions for each app" }).click();
  await expect(page).toHaveURL(/#instructions$/);
});
