# Library in Home

## Why

A person can save through their assistants, but cannot see in Home what their memory holds.
The approved design has a Library page that shows how the parts of a memory fit together, and a page for each kind.

## What changes

- Add the Library page with its five groups, their counts and the way into each kind.
- Add one list page for every kind of page, with a search inside it.
- Add three fixed reads to the owner-bound bridge: the counts, a list of one kind, and a search.
- Record how long each read takes, without its content.

## Impact

It builds on the viewer's bridge in `add-cloud-memory-viewer` and adds no table and no dependency.
The page that opens one note, collections and plans, files and the graph follow in their own changes. Until then, Library leaves out every entry that would lead nowhere.
