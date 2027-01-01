# Collections and plans in Home

## Why

Assistants save rows, such as what a person bought or played, and plans with their steps. A person can ask about them in a chat, but cannot look at them in Home.
The approved design gives every collection a table and a chart, and every plan a line through time.

## What changes

- Add a page that lists the collections by folder, and a page that lists the plans with their next step.
- Add one page for any collection: a table with sorting, filters, a range of days and pages, and a chart that fits the chosen field.
- Add a page for one row.
- Add one page for a plan: as a line, a timeline, a board or a table.
- Let a person download the rows of the filter in force, as CSV or JSON.
- Name the first collections and plans in Library, which until now had none to lead to.
- Add fixed reads for these to the owner-bound bridge. The memory server filters, sorts, groups and counts collections. The browser places only the items of a plan.

## Impact

It builds on `open-library-in-home` and adds no table and no dependency. It reads only.
These parts of the design follow later: sharing, charts with two groups, every row as a dot, linked collections, test results inside a row, saved views and rows that appear by themselves. Home shows no control for them until then.
