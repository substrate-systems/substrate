# Library in Home

## Why

A person can save through their assistants, but cannot see in Home what their memory holds.
The approved design has a Library page that shows how the parts of a memory fit together, and a page for each kind.

## What changes

- Add the Library page with its five groups, their counts and the way into each kind.
- Add one list page for every kind of page, with a search inside it.
- Add a plain page for one saved page, so that every entry of a list opens.
- Add four fixed reads to the owner-bound bridge: the counts, the map, a list or search, and one page.
- Let the bridge read only a page: a memory address, a short id or a path.
- Record how long each read takes, without its content.

## Impact

It builds on the viewer's bridge in `add-cloud-memory-viewer` and adds no table and no dependency.
Collections and plans, previews of files, and the graph with the connections between pages follow in their own changes. Until then, Library names no entry that would lead nowhere.
