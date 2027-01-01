import { expect, test } from "./fixtures";
import { blockingViolations } from "../exomem-design/accessibility";

// Only the journey server has the address that brings its copy buttons into the steps.
test("the steps copy the full address or offer a manual copy", async ({ page }) => {
  const address = process.env.EXOMEM_CLOUD_MCP_URL!;
  await page.goto("/exomem/docs");
  const choose = (app: string) =>
    page
      .getByRole("list", { name: "Your app" })
      .getByRole("link", { name: app, exact: true })
      .click();
  const copy = { name: `Copy ${address}`, exact: true };
  const claude = page.locator("#connect-claude");
  const inline = claude.getByRole("button", copy);
  const status = claude.getByRole("status");
  const line = page.locator("#connect-another-app").getByRole("button", copy);
  const message = line.locator('[aria-live="polite"]');

  // Parallel tests share the system clipboard and both buttons write the same text.
  const writes = await page.evaluateHandle(() => {
    const addresses: string[] = [];
    navigator.clipboard.writeText = async (text) => {
      addresses.push(text);
    };
    return addresses;
  });
  await expect(inline).toHaveText(address);
  await inline.click();
  await expect(status).toHaveText("Copied");
  expect(await writes.jsonValue()).toEqual([address]);
  await expect(status).toBeEmpty();

  await choose("Another app");
  await expect(line).toContainText(address);
  await expect(message).toHaveText("Copy");
  expect(await blockingViolations(page)).toEqual([]);
  await line.click();
  await expect(message).toHaveText("Copied");
  expect(await writes.jsonValue()).toEqual([address, address]);
  await expect(message).toHaveText("Copy");

  await page.evaluate(() => {
    getSelection()?.removeAllRanges();
    navigator.clipboard.writeText = async () => {
      throw new DOMException("Clipboard access denied", "NotAllowedError");
    };
  });
  await line.click();
  await expect(message).toHaveText("Select it");
  await expect(line.locator("code").first()).toHaveCSS("user-select", "all");
  await choose("Claude");
  await inline.press("Enter");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(address);
  await expect(status).toBeEmpty();
});
