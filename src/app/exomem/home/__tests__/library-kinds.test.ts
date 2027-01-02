import assert from "node:assert/strict";
import { it } from "node:test";
import {
  changedOn,
  isLibraryAddress,
  kindAt,
  kindWord,
  libraryHref,
  noteKindHref,
  pageHref,
  pageRef,
  plainExcerpt,
  shownTitle,
} from "../library-kinds";

it("an address under Library names a list, or nothing", () => {
  assert.equal(kindAt(["topics"], ""), "topics");
  const view = (address: string, name = "") => {
    const kind = kindAt(address.split("/"), name);
    return kind && typeof kind === "object" ? kind.view : null;
  };
  assert.deepEqual(view("insight"), { of: "type", type: "insight" });
  assert.deepEqual(view("profiles"), { of: "type", type: "profile" });
  assert.deepEqual(view("files/pdf"), { of: "files", file: "pdf" });
  assert.deepEqual(view("entity", "person"), { of: "entities", kind: "person" });
  assert.deepEqual(view("project", "river-walk"), { of: "project", key: "river-walk" });
  assert.deepEqual(view("other", "kite-log"), { of: "type", type: "kite-log" });
  for (const unknown of ["", "files/exe", "insight/more", "kite-log", "topics/paper-craft"])
    assert.equal(isLibraryAddress(unknown.split("/")), false, unknown);
  for (const name of ["", "../secret", "a b"]) assert.equal(kindAt(["topic"], name), null, name);
});

it("words of a link never stand alone as a title before the memory has confirmed them", () => {
  const title = (group: string, name: string) => (kindAt([group], name) as { title: string }).title;
  assert.equal(title("topic", "call-this-number"), "Topic “Call this number”");
  assert.equal(title("other", "call-this-number"), "Kind “Call this number”");
  assert.equal(title("entity", "person"), "People");
});

it("a name that a memory made stands behind the part of an address that is sent", () => {
  assert.match(libraryHref("topic", "paper-craft"), /\/library\/topic#paper-craft$/);
  assert.match(noteKindHref("insight"), /\/library\/insight$/);
  assert.match(noteKindHref("kite-log"), /\/library\/other#kite-log$/);
});

it("a page's address holds an id and never a path", () => {
  const uuid = "00000000-0000-4000-8000-000000000001";
  assert.match(pageHref(`evermatter://memory/${uuid}`)!, new RegExp(`/home/page/${uuid}$`));
  assert.match(pageHref(`evermatter://memory/${uuid}#part`)!, new RegExp(`/home/page/${uuid}$`));
  assert.match(pageHref("lantern.1000")!, /\/home\/page\/lantern\.1000$/);
  for (const other of ["plan.md", "Notes/Private plan.md", "evermatter://brief/x", "skill://x"])
    assert.equal(pageHref(other), null);
  assert.equal(pageRef(uuid), `evermatter://memory/${uuid}`);
  assert.equal(pageRef("lantern.1000"), "lantern.1000");
  assert.equal(pageRef("evermatter:"), null);
});

it("a kind that this page does not know keeps the memory's own name", () => {
  assert.equal(kindWord("organization", true), "Organisations");
  assert.equal(kindWord("kite-log", true, "Kite diary"), "Kite diaries");
  assert.equal(kindWord("vault.garden-log"), "Garden log");
  assert.equal(shownTitle("Evidence: receipt.pdf"), "receipt.pdf");
  assert.equal(shownTitle(null), "Untitled");
});

it("an excerpt becomes one plain line without the title above it", () => {
  assert.equal(
    plainExcerpt("# Slow fuse ## Claim A **dry** wick and [[Notes/Wax|wax]] last.", "Slow fuse"),
    "A dry wick and wax last."
  );
  assert.equal(plainExcerpt("# Slow fuse", "Slow fuse"), null);
  assert.equal(
    plainExcerpt("- [fact] The wick is dry #wax #wick ^dry - [risk] It burns #1 fast", null),
    "fact: The wick is dry risk: It burns 1 fast"
  );
  assert.equal(
    plainExcerpt("Serve at 20 ^C with #lemon - [x] Buy tea #shop", null),
    "Serve at 20 ^C with lemon - [x] Buy tea shop"
  );
  // A plain line after a line with a label keeps its last word.
  assert.equal(
    plainExcerpt("- [fact] The wick is dry #wax\n- We sailed to #Berlin", null),
    "fact: The wick is dry - We sailed to Berlin"
  );
  // The memory joins the lines of an excerpt with spaces, so " - " is the next line or a dash.
  for (const [excerpt, line] of [
    [
      "- [fact] The wick is dry #wax - We sailed to #Berlin",
      "The wick is dry - We sailed to Berlin",
    ],
    [
      "- [fact] The ferry leaves at seven - the late one is slower #ferry #pier ^ferry",
      "The ferry leaves at seven - the late one is slower",
    ],
    [
      "- [fact] Feed the rye starter at noon ^rye-feed ## Claim Bread needs #salt",
      "Feed the rye starter at noon Claim Bread needs salt",
    ],
    ["- [fact] Frost took the #beans early #garden", "Frost took the beans early"],
  ])
    assert.equal(plainExcerpt(excerpt, null), `fact: ${line}`);
  // A title that is only the start of a word stays.
  assert.equal(plainExcerpt("Teapots keep warm", "Tea"), "Teapots keep warm");
  assert.equal(plainExcerpt(null, null), null);
  // A path and a checksum are not the words of a file.
  for (const about of [
    "# Kite chat > Copied from `in/kite.md` by Evermatter adoption. The or",
    "# Kite chat ## Capture - Original filename: `kite.pdf` - SHA-256: `0a1b`",
  ])
    assert.equal(plainExcerpt(about, "Kite chat"), null, about);
});

it("a bare date is that day, and another year is named", () => {
  const clock = { now: Date.parse("2026-10-28T12:00:00"), timeZone: undefined };
  assert.equal(changedOn("2026-10-28", clock), "today");
  assert.equal(changedOn("2026-10-27", clock), "yesterday");
  assert.equal(changedOn("2026-06-14", clock), "14 June");
  assert.equal(changedOn("2025-06-14", clock), "14 June 2025");
  assert.equal(changedOn("no date", clock), null);
  assert.equal(changedOn(null, clock), null);
});
