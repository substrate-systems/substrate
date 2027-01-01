# Design

## Reads

| Read | Call to the memory server | When |
| --- | --- | --- |
| Counts | `inspect_memory` `schema.inspect` for `note-types` and `entity-types`, 64 entries at most | Library or a kind opens |
| Topics and projects | `read_page` of `evermatter://map`, and its continuation | Library, or a list of names, opens |
| List | `search_memory` with an empty query, one view's filter, 25 results or 100 for one kind of entity, its continuation, and the day up to which it lists | A view opens, or the person asks for the next page |
| A topic's list | `read_page` of the topic's view, and its continuation | A topic opens, or the person asks for the next page |
| Find | The same call as a list, with the person's words | The person submits |
| One page | `read_page` with the text part, as the viewer reads it | A page opens |

The browser names a view, not a tool or an argument. The route turns it into the server's own filter:

| View | Filter |
| --- | --- |
| Everything, which Library's own search uses | None |
| A page type, such as insights, profiles or skills | `types` |
| Newest | Every page type but sources |
| Entities | `types` |
| One kind of entity | `types` entity, and the browser keeps the folder of that kind |
| Files, or one kind of file | `types` source and `file_types` |
| Evidence | `types` source and the tag `evidence` |
| Sources | `types` source without the tag `evidence` |
| A project | `projects` |
| A topic | None: the server's own view of the topic, `evermatter://map/topic/` and its key |

The server stores evidence as a source page with the tag, so the tag separates the two.
A key that the memory does not know gives an empty list. The list of one page type uses the short answer. All others use the full answer, because only the full answer holds an entity's folder, which names its kind, and the kind of a file. The browser gets the folder's name. It gets a page's path only when the server names the page by nothing else.
The server filters by the fields that it keeps an index for. By any other field of a page, such as `entity_type` or `topics`, it refuses the question or opens every page for it, which a large memory does not do in time. So no view asks by one.
A list of one kind asks for 100 entities at a time and leaves out the other kinds. It goes on by itself past an answer that holds none of its own, and ends when it has shown as many as the memory counts of this kind.
The view of a topic holds what the server joins to it: through the page's own word, its project, its folder, its tags or a page that it links to. It never holds sources, evidence or files, and the page says so. It takes no phrase, so the page of a topic has no Find.
The bridge keeps the viewer's rules: a strict body, session, Origin, CSRF and tenant binding before a token is minted, a deadline and a bounded answer. For Library, Collections and Plans, the deadline is twelve seconds instead of the viewer's five and a list may be as large as a page, 1 MiB, because a slow answer serves a person better than none.
A page is read by a memory address, a short id or a path. The server gives other addresses to views that are no page, and reading one of those can write a small mark, so the route refuses them. The server strips white space from the ends of an address, so the route refuses an address that has any there, or a control character.

## What the owner's reading leaves behind

The server records each read and lists it as activity of the login that made it. Home reads through a login of its own. Its activity list leaves out the reads of that login, so Overview never says that an app recalled what the owner read in Home. A save made in Home stays, because Overview names the last save from this list.
The server's list holds 20 events, and Home's reads still take places in it. They join into one event a minute. They can push out an app's event, so when only Home's reads were there, Overview does not say that there was no activity. Leaving them out on the server is a change there.
The server also counts an opened page as recently read, as it does for an app.

## Speed

A page or a list may take two seconds and a search five. A large memory can take longer, and it answers several reads at once more slowly than one after the other.
So Library shows its shape at once, sends at most two reads at the same time, and says after one second that it is still loading.
Each part appears when its own read arrives. One failed part does not empty the others.
Nothing of Library loads before the person opens it. There is no timer; a return to the tab after a minute or more reads once again the counts and the first page of a list. A later page of a list, and the full list of topics or projects, are not read again, because their place belongs to the first answer.
What was read stays in the open tab until Home is left, so the way back is immediate. When it is older than a minute, it shows at once and is read again behind that, with the same exceptions.
A read that nobody waits for any more is not sent. A read without an answer after 15 seconds counts as failed and offers another try.
The place in a list and the last phrase belong to an entry of the browser's history, so Back finds them. The entry holds only a number for them, and they go when the session ends.
Each read logs its name, its outcome and its duration. The outcome of a refused read is the server's own fixed word for it. It logs no query, title, reference or account.

## What a number means

A count comes from the server's own graph of saved pages. When the server says that counts are unavailable, or leaves one out, Library shows no number.
Library never counts results to make a number and never adds counts of different kinds, except the types inside Notes and inside Entities, where every page has exactly one type.
The server counts sources and evidence as one, and files by kind not at all, so these entries show no number.
The number of notes is the sum of its types, and only when every type is in the answer.

## What a list may claim

A list is ordered by the last change. The server gives a mark for the next page and no number of pages, so the list shows the page it is on and the way to the next and the previous one.
The rest of this section is about lists from the server's search. One question to the server lists at most 100 pages, and for one kind of entity these are entities of every kind. The list then asks again for the pages up to the day where the last answer ended, and leaves out what it has shown of that day, so no page is lost or repeated.
When one day alone holds more than 100 pages, no question reaches the rest of that day. The list says so and goes on with the day before.
A search has no order by day, so it ends at 100 matches and says that a narrower phrase finds more.
A list ends when the server says that there are no more. When it ends below the memory's own count, or when a full answer does not say whether there are more, the list does not pass for complete.
A list of one kind ends at the count, so it cannot know of a page in the folder that the count leaves out.
A page without a date stands last, and a question by day never gives it. A list with a count then says that more is saved; a list without one, such as a project's, cannot know.
A topic's view goes on by its own mark until it ends. It is incomplete when its state is not `ready`. When it says that it is `stale`, it can lack what was saved last, and the list says that.
The marks of an incomplete answer to a search are those of the viewer's search. A list never says that it is complete when one of them is present.

## Addresses

Library, each kind and each page have an address of their own, so Back, reload and a link work.
A page's address holds only its short id or its stored id. A page that the server names only by its path is shown in a list without a link. A phrase that the person searched for never becomes part of an address.
The name of a topic, a project, a kind of entity or a kind that the memory added is made from the person's own words. It stands behind the `#` of the address. A browser does not send that part, so the name is in the person's own browser history, and in no request's address and no log. The read of the list carries it in its body. The words before the `#` are a fixed set.

## Release

`EXOMEM_CLOUD_LIBRARY_ENABLED` hides the routes and the menu entry until the reads have answered from a Cloud memory and the owner of the product has approved the page. It is `true` for everyone, or a list of account IDs, so that the check runs in chosen accounts first.
A wrong "off" delays a page that people do not have today. The switch is removed once the page is on for everyone.
