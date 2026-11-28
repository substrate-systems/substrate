import { expect } from "@playwright/test";
import { homeE2eEnvironment } from "./environment";
import { createOwner, signIn, test } from "./seed";

const { baseUrl, controlUrl } = homeE2eEnvironment();
const sourceRoute = "/api/exomem/cloud/home/paste";

function cellControl(tenantId: string) {
  return `${controlUrl}/__control/${tenantId}`;
}

test("Home saves pasted text on the signed-in owner's cell and confirms reuse", async ({
  page,
  context,
  request,
}) => {
  const owner = await createOwner();
  const other = await createOwner();
  await signIn(context, owner);
  await page.goto("/exomem/home");
  await page.getByRole("button", { name: "Add…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("button", { name: /Choose (files|photos or files)/ })
  ).toBeVisible();
  const text = "The gate opened.\nThe lights came on.";
  const paste = dialog.getByRole("textbox", { name: "Paste text" });
  for (const receipt of ["Text saved.", "Text already saved."]) {
    await paste.fill(text);
    await dialog.getByRole("button", { name: "Save text" }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    await expect(paste).toHaveValue("");
  }
  const ownCell = await request.get(cellControl(owner.tenantId));
  const otherCell = await request.get(cellControl(other.tenantId));
  expect((await ownCell.json()).pasteCalls).toEqual([text, text]);
  expect((await otherCell.json()).pasteCalls).toBeUndefined();
});

test("the paste route rejects another tenant, failed CSRF, links and oversized text before the cell", async ({
  context,
  request,
}) => {
  const owner = await createOwner();
  const other = await createOwner();
  await signIn(context, owner);
  const headers = { origin: baseUrl, "x-exomem-csrf": owner.csrf };
  for (const data of [
    { text: "A passage", tenant_id: other.tenantId },
    { text: "https://example.test/reference" },
    { text: "See https://example.test/reference in this passage." },
    { text: "é".repeat(8193) },
  ]) {
    const response = await context.request.post(sourceRoute, { headers, data });
    expect(response.status()).toBe(400);
  }
  const rejected = await context.request.post(sourceRoute, {
    headers: { ...headers, "x-exomem-csrf": "wrong" },
    data: { text: "A passage" },
  });
  expect(rejected.status()).toBe(403);
  for (const tenantId of [owner.tenantId, other.tenantId]) {
    expect((await (await request.get(cellControl(tenantId))).json()).pasteCalls).toBeUndefined();
  }
});

test("a lost receipt leaves the paste visible without a second write", async ({
  page,
  context,
  request,
}) => {
  const owner = await createOwner();
  await request.post(cellControl(owner.tenantId), { data: { dropPasteReceipt: true } });
  await signIn(context, owner);
  await page.goto("/exomem/home");
  const add = page.getByRole("button", { name: "Add…", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog");
  const text = "A paste that reached the cell before its reply was lost.";
  await dialog.getByRole("textbox", { name: "Paste text" }).fill(text);
  await dialog.getByRole("button", { name: "Save text" }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await add.click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Save unconfirmed" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(dialog.getByRole("textbox", { name: "Paste text" })).toHaveValue(text);
  expect((await (await request.get(cellControl(owner.tenantId))).json()).pasteCalls).toEqual([
    text,
  ]);
});
