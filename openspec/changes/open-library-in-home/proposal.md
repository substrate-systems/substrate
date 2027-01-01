# Library in Home

## Why

A person can save through their assistants, but cannot see in Home what their memory holds.
The approved design has a Library page that shows how the parts of a memory fit together, and a page for each kind.

## What changes

- Add the Library page with four groups, their counts, the newest pages, the way into each kind, and a picture of how the parts fit together.
- Add one list page for every kind of page, with a search inside it, except in a topic.
- Add a plain page for one saved page, so that every entry that the memory names by an id opens.
- Add four fixed reads to the owner-bound bridge: the counts, the map, a list or search, and one page.
- Let the bridge read only a page: a memory address, a short id or a path.
- Record how long each read takes, without its content.
- Leave Home's own reads out of the activity that Home shows, so that the owner's reading does not look like an app's.

## Impact

It builds on the viewer's bridge in `add-cloud-memory-viewer` and adds no table and no dependency.
Collections and plans, previews of files, and the graph with the connections between pages follow in their own changes. Until then, Library links to nothing that has no page yet. The picture names collections, plans and connections as plain words.
