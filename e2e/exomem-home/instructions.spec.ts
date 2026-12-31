// The instructions of an app: Copy hands over the whole text the Evermatter guide asks for at the
// saved level, not only the level's block.

import { expect } from "@playwright/test";
import { ASSISTANTS, pasteFor } from "../../src/app/exomem/home/assistant-instructions";
import { connectApp, createOwner, signIn, test } from "./seed";

const guide = (id: string) => ASSISTANTS.find((assistant) => assistant.id === id)!;

test("each app's Copy hands over its whole paste, before and after it is connected", async ({
  page,
}) => {
  const owner = await createOwner();
  await connectApp(owner, { platform: "claude" });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page.context(), owner);
  await page.goto("/exomem/home/apps");
  const copied = () => page.evaluate(() => navigator.clipboard.readText());

  // No saved level: chat apps get the level that the memory server answers.
  const row = page.locator("#instructions");
  await expect(row.getByText(/^Settings › Profile/)).toBeVisible();
  await row.getByRole("button", { name: "Copy the Claude instructions" }).click();
  await expect(row.getByRole("button", { name: "Copied: the Claude instructions" })).toBeVisible();
  expect(await copied()).toBe(pasteFor(guide("claude-ai"), "maximal").text);

  await row.getByRole("button", { name: "Read the Claude instructions" }).click();
  const pane = page.getByRole("dialog");
  await expect(pane).toHaveAccessibleName("Claude instructions");
  await expect(pane.locator("pre")).toHaveText(pasteFor(guide("claude-ai"), "maximal").text);
  await page.keyboard.press("Escape");

  // An app that is not connected yet shows its text with its address.
  await page.getByRole("button", { name: "Add an app" }).click();
  await pane.getByRole("button", { name: /^Codex/ }).click();
  await expect(pane).toHaveAccessibleName("Connect Codex");
  await pane.getByRole("button", { name: "Copy the Codex instructions" }).click();
  await expect(pane.getByRole("button", { name: "Copied: the Codex instructions" })).toBeVisible();
  expect(await copied()).toBe(pasteFor(guide("codex"), "balanced").text);
  await page.keyboard.press("Escape");

  // ChatGPT has one field: one Copy, and what only a longer field holds waits behind a question.
  await page.getByRole("button", { name: "Add an app" }).click();
  await pane.getByRole("button", { name: /^ChatGPT/ }).click();
  await expect(pane).toHaveAccessibleName("Connect ChatGPT");
  await pane.getByRole("button", { name: "Connect without the plugin" }).click();
  await expect(pane.getByText(/› ChatGPT instructions, then “Save”$/)).toBeVisible();
  await expect(pane.getByText(/^On a phone · .* › Custom Instructions$/)).toBeVisible();
  await expect(
    pane.getByText(
      "On Free and Go, this text leaves out the rules for your skills, facts from your work and files that you give it."
    )
  ).toBeVisible();
  await pane.getByRole("button", { name: "Copy the ChatGPT instructions" }).click();
  await expect.poll(copied).toBe(pasteFor(guide("chatgpt"), "maximal").text);
  const more = pane.getByRole("button", { name: "Copy more ChatGPT instructions" });
  await expect(more).toHaveCount(0);
  await pane.getByRole("button", { name: "On ChatGPT Plus or higher, add this too" }).click();
  await more.click();
  await expect.poll(copied).toBe(pasteFor(guide("chatgpt"), "maximal").more);
});
