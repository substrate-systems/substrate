import { expect } from "@playwright/test";
import { EXOMEM_SIGN_IN_EVENT_KEY } from "../../src/lib/exomem-hosted/hosted-browser";
import { homeE2eEnvironment } from "./environment";
import { connectApp, createOwner, pool, signIn, test } from "./seed";

const { baseUrl, controlUrl } = homeE2eEnvironment();
const sourceRoute = "/api/evermatter/cloud/home/paste";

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
  await page.getByRole("button", { name: "Add text or files", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("button", { name: /Choose (files|photos or files)/ })
  ).toBeVisible();
  // Slides paste line breaks as vertical tabs and PDFs paste page breaks as form feeds.
  const text =
    "HTTP: connection notes\nHTTPS:\nHTTP:\tConnection notes\nDraftHTTP:chapter notes.\vSlide two\fPage two";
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
  const removed = "Removed a card number from the text before saving.";
  const warning = `${removed} Tell the person; the kept text shows where it was.`;
  // What the writer notes for an assistant stays off the page.
  const registered = "NEW_SOURCE_KIND: registered 'pasted-text'. Edit the file to rename it.";
  await request.post(cellControl(owner.tenantId), {
    data: { pasteWarnings: [warning, registered], pasteWarningCount: 3 },
  });
  await paste.fill("A new passage.");
  await dialog.getByRole("button", { name: "Save text" }).click();
  await expect(
    dialog.getByText(`${removed} The kept text shows where it was.`, { exact: true })
  ).toBeVisible();
  await expect(
    dialog.getByText("Check the saved text: some of it may have been taken out.")
  ).toBeVisible();
  await expect(dialog.getByText("NEW_SOURCE_KIND")).toHaveCount(0);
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
    { text: "https:\n//example.test/reference" },
    { text: "www.example.test/reference" },
    { text: "    www.example.test/reference" },
    { text: "    [reference](https&#58;//example.test/reference)" },
    { text: "[reference](https&#58;//example.test/reference)" },
    { text: "`https&#58;//example.test/reference`" },
    { text: "```\nhttps&colon;//example.test/reference\n```" },
    { text: "[reference](/&#92;example.test/reference)" },
    { text: '<a href="https&#58;//example.test/reference">a link</a>' },
    { text: "\uD800" },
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
  await signIn(context, other);
  for (const prefix of ["- ".repeat(8000), "> - ".repeat(4000), "[^a]: - ".repeat(2000)]) {
    // The checker can find the link, time out or exit early under resource pressure.
    // Every outcome must refuse the request before the writer call.
    const text = prefix + "[reference](//example.test/reference)";
    const response = await context.request.post(sourceRoute, {
      headers: { ...headers, "x-exomem-csrf": other.csrf },
      data: { text },
    });
    expect([
      "HOME_PASTE_MARKUP_UNSUPPORTED",
      "HOME_PASTE_TOO_COMPLEX",
      "HOME_PASTE_CHECK_UNAVAILABLE",
    ]).toContain((await response.json()).error?.code);
  }
  for (const tenantId of [owner.tenantId, other.tenantId]) {
    expect((await (await request.get(cellControl(tenantId))).json()).pasteCalls).toBeUndefined();
  }
});

test("a refused or malformed receipt is never reported as saved", async ({ context, request }) => {
  const owner = await createOwner();
  await signIn(context, owner);
  const headers = { origin: baseUrl, "x-exomem-csrf": owner.csrf };
  const operational = {
    ok: true,
    terminal: true,
    mutated: true,
    state: "committed",
    receipt_id: "fixture-receipt",
    path: "Knowledge Base/Sources/Pasted Text/fixture.md",
    warnings_count: 0,
  };
  const receipt = (change: Record<string, unknown>, operationalChange = {}) => ({
    id: "fixture-source",
    warnings: [],
    diagnostics: { operational: { ...operational, ...operationalChange } },
    ...change,
  });
  const cases: Record<string, unknown>[] = [
    { pasteRefusal: "Not saved: Memory is still starting up." },
    { pasteAnswer: receipt({ capture_outcome: "reused" }) },
    { pasteAnswer: receipt({}, { mutated: false }) },
    { pasteAnswer: receipt({}, { state: "settled" }) },
    { pasteAnswer: receipt({ source_projection: { retired: true } }) },
    { pasteAnswer: receipt({}, { ok: false }) },
    { pasteAnswer: receipt({}, { path: "Knowledge Base/Notes/elsewhere.md" }) },
    { pasteAnswer: { user_summary: "Saved" } },
  ];
  for (const [index, answer] of cases.entries()) {
    const text = `Receipt case ${index}`;
    await request.post(cellControl(owner.tenantId), {
      data: { pasteRefusal: null, pasteAnswer: null, ...answer },
    });
    const response = await context.request.post(sourceRoute, { headers, data: { text } });
    expect(response.status(), `case ${index}`).toBe(200);
    expect(await response.json(), `case ${index}`).toEqual({ state: "unknown" });
    // Each case reached the cell with its own override, not the previous case's.
    const control = await (await request.get(cellControl(owner.tenantId))).json();
    expect(control.pasteCalls.at(-1), `case ${index}`).toBe(text);
    expect(control.pasteCalls, `case ${index}`).toHaveLength(index + 1);
    expect(control.pasteRefusal ?? null, `case ${index}`).toEqual(answer.pasteRefusal ?? null);
  }
});

test("a lost receipt leaves the paste visible without a second write", async ({
  page,
  context,
  request,
}) => {
  // The route waits out its real 15 s cell deadline before it answers "unknown".
  test.setTimeout(60_000);
  const owner = await createOwner();
  await request.post(cellControl(owner.tenantId), { data: { dropPasteReceipt: true } });
  await page.clock.install();
  await signIn(context, owner);
  await page.goto("/exomem/home");
  const add = page.getByRole("button", { name: "Add text or files", exact: true });
  await add.click();
  const dialog = page.getByRole("dialog");
  const text = "A paste that reached the cell before its reply was lost.";
  await dialog.getByRole("textbox", { name: "Paste text" }).fill(text);
  await dialog.getByRole("button", { name: "Save text" }).click();
  await expect
    .poll(async () => (await (await request.get(cellControl(owner.tenantId))).json()).pasteCalls)
    .toEqual([text]);
  await pool.query(
    "UPDATE exomem_cloud_cells SET ready = false, observed_state = 'failed' WHERE cell_id = $1",
    [owner.cellId]
  );
  const status = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/evermatter/status"
  );
  await page.clock.fastForward(31_000);
  expect((await (await status).json()).status.state).toBe("degraded");
  await expect(dialog.getByRole("alert").filter({ hasText: "Save unconfirmed" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(dialog.getByRole("textbox", { name: "Paste text" })).toHaveValue(text);
  await expect(dialog.getByRole("button", { name: "Save text" })).toBeDisabled();
  await pool.query(
    "UPDATE exomem_cloud_cells SET observed_state = 'provisioning' WHERE cell_id = $1",
    [owner.cellId]
  );
  await page.clock.fastForward(31_000);
  await expect(page.locator("main").getByText("Check again", { exact: true })).toBeVisible();
  // A memory that starts again keeps Home, so the pane stays with its text.
  await expect(dialog.getByRole("textbox", { name: "Paste text" })).toHaveValue(text);
  await expect(dialog.getByRole("button", { name: "Save text" })).toBeDisabled();
  await expect(page.getByText("Save unconfirmed. Keep a copy of this text.")).toHaveCount(1);
  expect((await (await request.get(cellControl(owner.tenantId))).json()).pasteCalls).toEqual([
    text,
  ]);
});

test("Home reloads for a different account and drops the previous owner's draft and apps", async ({
  page,
  context,
  request,
}) => {
  const owner = await createOwner();
  const other = await createOwner();
  await connectApp(owner, { name: "First owner notes", platform: null });
  await connectApp(other, { name: "Second owner notes", platform: null });
  await request.post(cellControl(owner.tenantId), { data: { dropPasteReceipt: true } });
  await signIn(context, owner);
  await page.goto("/exomem/home");
  await expect(page.getByText("First owner notes", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add text or files", exact: true }).click();
  const text = "A draft from the previous browser account.";
  await page.getByRole("textbox", { name: "Paste text" }).fill(text);
  await page.getByRole("button", { name: "Save text" }).click();
  await expect
    .poll(async () => (await (await request.get(cellControl(owner.tenantId))).json()).pasteCalls)
    .toEqual([text]);

  const secondTab = await context.newPage();
  await secondTab.goto("/exomem/privacy");
  await signIn(context, other);
  await secondTab.evaluate(
    (key) => localStorage.setItem(key, String(Date.now())),
    EXOMEM_SIGN_IN_EVENT_KEY
  );
  await expect(page.getByText("Second owner notes", { exact: true })).toBeVisible();
  await expect(page.getByText("First owner notes", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Add text or files", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Paste text" })).toHaveValue("");
  expect(
    (await (await request.get(cellControl(other.tenantId))).json()).pasteCalls
  ).toBeUndefined();
});
