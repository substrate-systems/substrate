# Design

## Reads

| Read | Call to the memory server | When |
| --- | --- | --- |
| Counts | `inspect_memory` `schema.inspect` for `note-types` and `entity-types`, 64 entries at most | Library or a kind opens |
| Topics and projects | `read_page` of `evermatter://map`, and its continuation | Library, or a list of names, opens |
| List | `search_memory` with an empty query, one view's filter, 25 results, and its continuation | A view opens, or the person asks for the next page |
| Find | The same call with the person's words | The person submits |
| One page | `read_page` with the text part, as the viewer reads it | A page opens |

The browser names a view, not a tool or an argument. The route turns it into the server's own filter:

| View | Filter |
| --- | --- |
| A page type, such as insights, profiles or skills | `types` |
| Newest | `types`: the notes that people read most, and entities |
| Entities, or one kind of entity | `types` and the page's `entity_type` field |
| Files, or one kind of file | `types` source and `file_types` |
| Evidence | `types` source and the tag `evidence` |
| Sources | `types` source without the tag `evidence` |
| A project | `projects` |
| A topic | The page's `topics` field |

The server stores evidence as a source page with the tag, so the tag separates the two.
A key that the memory does not know gives an empty list. Every list but that of one page type uses the full answer, because only that one holds the folder that names an entity's kind and the kind of a file. The browser gets the folder's name and not the path.
The bridge keeps the viewer's rules: a strict body, session, Origin, CSRF and tenant binding before a token is minted, a five-second deadline and a bounded answer.
A page is read by a memory address, a short id or a path. The server gives other addresses to views that are no page, and reading one of those can write a small mark, so the route refuses them.

## Speed

A page or a list may take two seconds and a search five. A list takes well under a second on a small memory; a large one is not measured.
So Library shows its shape at once, sends at most three reads at the same time, and says after one second that it is still loading.
Each part appears when its own read arrives. One failed part does not empty the others.
Nothing of Library loads before the person opens it. There is no timer; a return to the tab after a minute or more reads once again what is shown. A second page of a list is not read again, because its place belongs to the first answer.
What was read stays in the open tab until Home is left, so the way back is immediate. A read that nobody waits for any more is not sent.
Each read logs its name, its outcome and its duration. It logs no query, title, reference or account.

## What a number means

A count comes from the server's own graph of saved pages. When the server says that counts are unavailable, or leaves one out, Library shows no number.
Library never counts results to make a number and never adds counts of different kinds, except the types inside Notes and inside Entities, where every page has exactly one type.
The server counts sources and evidence as one, and files by kind not at all, so these entries show no number.
The number of notes is the sum of its types, and only when every type is in the answer.

## What a list may claim

A list is ordered by the last change. The server gives a mark for the next page and no number of pages, so the list shows the page it is on and the way to the next and the previous one.
A list ends when the server gives no continuation.
The marks of an incomplete answer are those of the viewer's search. A list never says that it is complete when one of them is present.

## Addresses

Library, each kind and each page have an address of their own, so Back, reload and a link work.
A page's address holds only its short id or its stored id. A page that the server names only by its path is shown in a list without a link. A phrase that the person searched for never becomes part of an address.

## Release

`EXOMEM_CLOUD_LIBRARY_ENABLED` hides the routes and the menu entry until the reads have answered from a Cloud memory and the owner of the product has approved the page.
A wrong "off" delays a page that people do not have today. The switch is removed once the page is on for everyone.
