# Design

## Contract

Use the approved viewer board and shared components. Preserve its desktop and phone reader replacement, themes, graph interaction and reduced motion.
Do not add the offered but undrawn neighbourhood strip. This delivery is read-only; it adds no review or graph mutation commands.

## Cell bridge

Reuse the first-party browser grant and short-lived token mint in `cloud-home-mcp.ts`.
Keep Home's existing operations unchanged. Add a narrow viewer wrapper for exactly three calls: `inspect_memory` with `graph.map`, `search_memory` and `read_page`. Library's fixed reads share this wrapper; `open-library-in-home` names them.
The memory server refuses a name that it does not list, and it keeps no earlier names.
Routes select the operation and all fixed arguments. A browser never selects a tool, gateway, tenant or cell.

All three routes use POST, strict bodies, the existing session resolver, Origin checks and CSRF validation.
Queries and note references stay out of URLs. The initial map returns the session's tenant binding.
Later reads carry that binding as a consistency check; the session remains the authorization source.
Reject a changed binding before minting a token or calling the cell. Clear cached content on authorization or account changes.

The map requests the protocol's 200-node and 400-edge drawing limits.
Search uses ordinary assistant retrieval with bounded results, without a deep or graph-enriched request.
The memory server places the map and the search answer under `result`, and a page at the top level.
A compact search result names its page by a short id, and by a reference when the page has a stored one. It carries a path only when the server cannot name the page. The call asks for no passages, so a match is a page or a small data file.
An entry for a page that a rule withholds names no page. The viewer leaves it out and marks the answer as incomplete.
The browser follows opaque continuation pages. Three marks show that an answer may not be everything, and the viewer passes each on:
`notice` for a search that did not cover everything, `list_changed` for a ranking that changed between pages,
and `more_may_match` without a continuation for a ranking that ended before the matches did.
For a person whose access a rule limits, the server can cut a full page without a mark, so the viewer never calls a list complete.
Search runs on submit, not on each typed letter, because one search can take seconds and shares the customer's call limit with the assistants.
A failed read waits for the person's retry instead of a timer, for the same reason.
Read uses the existing governed note operation. Preserve canonical memory references and source paths without title-based resolution.
The route returns only the note's title, its path when the source gives one, its summary and text, and what is left out.
A long extracted text arrives in parts, without the page's path. Its first part carries the page's own notes separately, and the reader shows both.
A picture's page arrives without its readings block and without its path. The block holds the places of the recognised words and any attached readings.
The recognised text itself stays on the page. The reader says that these details are not shown.
A rule can release only an excerpt of a page. That reply has no frontmatter and no further part, and the reader says that it is an excerpt.
An answer in an unexpected shape becomes unavailable. The log then names the operation and each field once, never their content.
The reader accepts a memory address, a short id or a path. The server gives other addresses to views that are no page, and reading one of those can write a small mark.
Selecting a note reads its actual preview through that same owner-bound route. Opening the reader makes a fresh authorization check.
Use the existing five-second timeout. Map and note answers have a one-mebibyte transport ceiling; search and Home keep the existing one.
A false size refusal costs an unavailable browser view and prevents an unbounded response from exhausting the web process.

## Honest data

Keep source coverage, observed counts, exact nullable totals and drawing limits separate.
Preserve relation instance and definition identities. Do not infer a relation's meaning from its spelling.
Build chips from the returned vocabulary. Reconcile any missing presentation metadata before implementing semantic line patterns.
Unknown review counts and dates remain unknown. The map cannot manufacture review state or claim that omitted nodes have known positions.

## Supplied components

Reuse the shared phone sheet for the peeking and expanded panels, with the same content in the desktop panel.
Use D3 for layout and drag, wheel and touch-pinch gestures. The supplied motion engine continues to animate the graph.
Keep edge labels inside the map and trim connections at solid node boundaries. Pausing motion does not mark a reachable view unavailable.

## Release

Use `EXOMEM_CLOUD_VIEWER_ENABLED` to expose the new viewer after the required cell capability is available.
An off flag hides only this unfinished capability; a false off delays access to the viewer.
Existing Home, signup and admission continue under their own controls.
Source publication and cell rollout retain their existing owners. Do not infer capability from source merge or package publication.
