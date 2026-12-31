# Design

## Reads

| Read | Call to the memory server | When |
| --- | --- | --- |
| Counts | `inspect_memory` `schema.inspect` for `note-types`, `entity-types` and `relations`, 64 entries at most | Library or a kind opens |
| Topics and projects | `read_page` of `evermatter://map` | Library opens |
| List of a kind | `search_memory` with an empty query, one type, tag or file kind, 25 results, and its continuation | A kind opens, or the person asks for more |
| Find | `search_memory` with the person's words, 25 results, over everything or inside a kind | The person submits |

The browser names a view, not a tool or an argument. A view is one of the fixed ones (sources, evidence, files, entities, skills, profiles), or a page type or an entity type in the shape that the server uses for its keys.
A type that the memory does not know gives an empty list. The route adds every other argument.
The bridge keeps the viewer's rules: a strict body, session, Origin, CSRF and tenant binding before a token is minted, a five-second deadline and a bounded answer.

## Speed

A page or a list may take two seconds and a search five. A list takes well under a second on a small memory; a large one is not measured.
So Library shows its shape at once, sends at most three reads at the same time, and says after one second that it is still loading.
Each part appears when its own read arrives. One failed part does not empty the others.
Nothing of Library loads before the person opens it. There is no timer; a return to the page after a minute or more reads once again.
Each read logs its name, its outcome and its duration. It logs no query, title, reference or account.

## What a number means

A count comes from the server's own graph of saved pages. When the server says that counts are unavailable, or leaves one out, Library shows no number.
Library never counts results to make a number and never adds counts of different kinds, except the types inside Notes and inside Entities, where every page has exactly one type.
The kinds of files have no count, so their entries show none.

## What a list may claim

A list is ordered by the last change. It ends when the server gives no continuation and no mark that more may match.
The marks of an incomplete answer are those of the viewer's search. A list never says that it is complete when one of them is present.

## Addresses

Library, each kind and each page have an address of their own, so Back, reload and a link work.
A page's address holds only its short id or its stored id. A phrase that the person searched for never becomes part of an address.

## Release

`EXOMEM_CLOUD_LIBRARY_ENABLED` hides the routes and the menu entry until the reads have answered from a Cloud memory and the owner of the product has approved the page.
A wrong "off" delays a page that people do not have today. The switch is removed once the page is on for everyone.
