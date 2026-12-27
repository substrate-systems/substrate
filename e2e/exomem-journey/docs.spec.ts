import { expect, test } from "./fixtures";
import { blockingViolations } from "../exomem-design/accessibility";

// Only the journey server has the address that brings both copy buttons into Docs.
test("the address line and the steps copy the full address or offer a manual copy", async ({
  page,
}) => {
  const address = process.env.EXOMEM_CLOUD_MCP_URL!;
  await page.goto("/exomem/docs");
  const copy = { name: `Copy ${address}`, exact: true };
  const line = page.getByRole("button", copy).first();
  const message = line.locator('[aria-live="polite"]');
  const steps = page.locator("#connect-claude");
  const inline = steps.getByRole("button", copy);
  const status = steps.getByRole("status");
  await expect(inline).toHaveText(address);
  await expect(line).toContainText(address);
  await expect(message).toHaveText("Copy");
  expect(await blockingViolations(page)).toEqual([]);

  // Parallel tests share the system clipboard and both buttons write the same text.
  const writes = await page.evaluateHandle(() => {
    const addresses: string[] = [];
    navigator.clipboard.writeText = async (text) => {
      addresses.push(text);
    };
    return addresses;
  });
  await line.click();
  await expect(message).toHaveText("Copied");
  expect(await writes.jsonValue()).toEqual([address]);
  await inline.click();
  await expect(status).toHaveText("Copied");
  expect(await writes.jsonValue()).toEqual([address, address]);

  await expect(message).toHaveText("Copy");
  await expect(status).toBeEmpty();
  await page.evaluate(() => {
    getSelection()?.removeAllRanges();
    navigator.clipboard.writeText = async () => {
      throw new DOMException("Clipboard access denied", "NotAllowedError");
    };
  });
  await inline.press("Enter");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(address);
  await expect(status).toBeEmpty();
  await line.click();
  await expect(message).toHaveText("Select it");
  await expect(line.locator("code").first()).toHaveCSS("user-select", "all");
});
