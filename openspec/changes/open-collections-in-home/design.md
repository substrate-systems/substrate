# Design

## Reads

| Read | Call to the memory server | When |
| --- | --- | --- |
| Lists | `query_records` or `query_plan_items` without a collection | Collections or Plans opens |
| Fields | `inspect_memory` `records.describe` | A collection opens |
| Rows | `query_records` or `query_plan_items` with filters, one sorting, a range of days, the columns of a table, up to 200 rows, and the continuation | A table, a page of it, a row or a plan opens |
| Groups | `query_records` with a typed grouped query, else with the plain `group` | A chart opens, or the strip of days over a collection |
| One number | `query_records` with `count`, `sum`, `avg`, `min` or `max` | A chart of one number opens |

The browser names a collection by its id, a field that the collection declares, and one of the listed operations. The route builds the call. It sends no SQL and takes none.
The bridge keeps the rules of Library's reads: a strict body, session, Origin, CSRF and tenant binding before a token is minted, the twelve-second deadline and a bounded answer.
It removes the server's own columns from each row, such as versions. The server finds one row by its record id or plan id, so that id is the word of a row's address, and a row's page filters by it. A row without such an id has no page.
The route checks the form of a field's name. Whether the collection has the field is the server's answer. A grouped question refuses a name with a dot, which the server would read as a field of a linked collection.
The plain question compares two values by the number that they begin with, so for "is" the route sends a text as the one member of a list, which the server compares as a whole.
A failed answer is logged by the first part of its shape, because the names inside a collection are the person's own.

### One answer is not one page

The server limits the size of an answer, so it can hold fewer rows than asked for. A page of a table takes up to six answers and then shows what it has. The next page goes on exactly there, and its numbers count the rows that stood before it.
A row that is too large for one answer comes as the parts of its text. Home joins them before it shows the row. The server counts the characters of that text, and Home goes by the server's places, not by its own count.
A whole plan takes up to 20 answers, or four for its row in the list of plans, and a file up to 400. Past that, the plan says how many items it shows, its row shows the number of items, and no file is made.
Without named columns the server leaves long texts out of a plain question. Home names the columns for a table, and asks for all of them for a row's page and a file.

### Refusals

| The server says | Home |
| --- | --- |
| Typed groups are not available, or not for this field or value | Asks the plain question. Where that has no answer: "Your memory can count these items by a name, and not by time or as a sum." |
| Too many groups, or an answer that is too large | "These are too many groups to draw", with longer steps, fewer days or another group as the way on |
| Too much work or time | In a chart, after the longer limit too: "Your memory needs too long to count this", with fewer days or another group as the way on. A collection's table in its first order, which nobody chose: reads again without an order. In a table with a chosen order, a filter or days: says so and offers all items |
| An unknown field in a filter or a sorting | Says so and offers all items |
| An older state of the collection or plan | Begins again at the first page. When the reader stood on a later page, it says so |
| No such collection | "This collection could not be found in your memory." |
| Anything else | "can’t be read right now", with another try |

## Two kinds of storage

A memory keeps a collection in its fast store or in files. Filters, sorting, days, counts, sums and pages work for both with the plain query.
Only the store answers a typed grouped query. It ranks the groups by size, pages through them, and groups a date by day, week or month.
With a filter, the store gives every group in one answer, and its cursor leads through the filtered rows. Home then takes the one answer and does not follow the cursor.
When the grouped count of an open chart takes too long, Home asks once more with the memory's longer limit. The memory makes one long count at a time, so Home waits and tries again a few times, and an assistant's long count can be refused meanwhile. A small chart on a card and the strip of days never ask for it, and are then shown without their bars.
The plain grouping gives at most 20 groups, by name, and only their counts. Home puts them in order of size. When it says that there are more, the page offers no chart of that field and says why.
Home asks the typed query first, and the plain one when the typed one is refused. That is so for a collection in files, and for a filter on a link or on a field with times. The page shows no difference except in what a chart can show.
The typed query takes the days of a field with times only where it groups by that field. For any other group Home asks the plain query, with everything before the next day, so that the last second of a day counts too.
A derived collection, whose rows come only from imports, answers typed questions alone. Home has no table for it yet, so its page says that the items can’t be read right now.

## What the fields decide

The collection's own fields decide the columns and the first chart. Nothing is written for one subject.
The first column is a field named title or name, else the first text field of the natural key, else the first text field. The first date of a collection stands directly after it and gives the first order, the newest day first. A collection without a date, and a plan, is in order of its names. A table shows at most six columns on a PC, and the name and two facts on a phone. The person can choose others.

| Grouped by | First chart |
| --- | --- |
| Nothing | One number |
| Up to 7 groups with short names | Bars |
| More groups, or long names | Ranked bars, 12 at a time |
| A date, up to 60 steps | Bars |
| A date, more steps | Line |

A chart that does not fit stays visible, cannot be chosen and says why.
The first group is the first text field, other than the name, whose values are few enough for the server to list them, else the first field with fixed words, else the first date, else none. Years are the sums of their months, and an average has no years.
A value that does not match its field's type is shown as written. A number keeps its digits, and only an average is rounded. A fixed word of three or more small letters, also with underscores between them, gets a capital and spaces. Every other one stays as saved, because "O-", "3-5" and "mm" are words of their own. Where two bars or two choices would then read the same, as "hall" and "Hall", both stand as saved. That holds for the group without a value too: it is "Empty", or "No value" beside a saved "Empty".
A chart by time leaves out the items whose day the server cannot tell: no value, no date, or a time without a zone. The server counts them in the whole collection and not for the filter, and the chart says it that way. The table of a bar goes by the written day. So it also lists a time without its zone, and where a collection keeps the offset in a field of its own, a bar can count an item under another day. Whenever days of a field with times are chosen, the page says that the two numbers can differ.
More than 10,000 steps are not drawn, and the chart asks for longer ones.
A bar keeps the filters and the days in force when it opens its rows; days of another field go on as filters. Where that makes more than the 16 filters that one question takes, the bar cannot be chosen.
Items without a value, with an empty text or without the field are one group, "Empty", because one filter finds them all.
Sums, averages, the lowest and the highest are offered only for a number field. A text field is a currency when its name says so, as `currency_code`, or when the memory lists its values and each is a currency code in capitals. Every number field counts as an amount, because Home cannot tell money from a quantity. An amount waits for its own currency, as `fee` for `fee_currency`, or for every currency field when none is its own. Each field that it waits for needs one chosen currency, unless all rows have the same in it or none has any. Home counts the values of the first two such fields, so any further one always needs a choice. A row without one beside rows in EUR is an amount that Home cannot place, so the choice is needed there too. Home asks for the currencies with the plain grouping, because the server lists no values of a text field in the store's short form and never says how many rows have none. Where there are too many to list, the filter takes a whole currency as it is typed.

## Numbers

Every number comes from the server for the filter that is in force: the total, the groups and the sums. Only a plan is different: see below.
The table says "26 to 50 of 64" from the server's exact total. Its pages follow the server's continuation, so a person goes on or back, and not to any page by number.
When the collection changes between two pages, the server refuses the old continuation. The page then starts again at the first page and says so.

## Days and times

The day of an item is the day in its own text. The filters, the ranges, the steps of a chart and the table all take that day. "Up to" a day takes the whole of it.
A date and a time are therefore shown as they were written. Only a time in UTC, which names no place, moves to the reader's clock, so around midnight it can be shown on the day before or after the one that counts it. A collection with a field for the offset counts its steps by that field, and the table still shows the time by this rule. The page of a row also gives the offset of a time that is not in UTC.
The range of days has a from and a to date. The quick choices are a year, a month, a week and a day, with arrows to the next and the last one.

## Plans

A plan is a collection with known fields, and it has a page of its own. The groups are, in this order: done, late, under way, waiting on someone, today, next, no date yet, ideas, and areas. What is blocked waits too. An area only gathers items and has no state, so it is never a next step.
An item has up to two last days, the end of its window and the deadline in a field `due`. It is late when the first of them is past and it is neither completed nor cancelled. The timeline and the words "until" and "to" show the window by its own days, and a deadline on another day is added as "by" and its day. A deadline is never the end of a window: an item with only a start, or only a deadline, is a point on that day. A cancelled item is not shown in the line; the sum above the line counts it and the table has it.
Home reads the items that were put away too, because an assistant puts a finished item away in the same step. A completed one is done and a cancelled one dropped. The server puts away only what it takes as finished or dropped, and Home cannot tell which one a status of the memory's own means. So such an item is "Put away", with its status as its word. Like a dropped one, the sum counts it and the table has it.
A memory can have statuses of its own, and Home cannot know which of them are finished. Such an item stands under way with its status as its word, and is never called late.
The server does not place an item in these groups, so the browser does, for the items that it read, and counts them. Home reads at most 600 items of a plan. A longer one says how many it shows, and the table has the rest.
The server describes no fields for a plan, so Home knows the fixed ones and adds those that the items hold.
Inside a group, what is to come stands by its start, or by its first last day where it has no start. Everything else stands by its first last day, what is done newest first. In every group, an item without that day stands last. The next step is the first late item, else the first under way that has a last day, else the first to come, else another one under way, waiting, without a date, or an idea. An item with a status of the memory's own can be finished already, so it is the next step only when no other item is left.
The row of a plan in the list shows its next step, which needs a read of that plan. The list shows every name at once and reads the steps two at a time, for the plans that are on screen. The small chart on a collection's card follows the same rule.
A plan with more than 600 items shows its number of items there, because a part of it does not say what comes next.

## Speed

The limits are those of Library: two seconds for a list or a table. The memory server has to filter and group, and the browser holds only the rows of one page.
Nothing loads before a person opens it. Typing in Find starts no read; Enter does.
The parts of Home share two reads at once. The levels, the live view and the news stand behind a page: they take one place while the page has reads of its own, and two otherwise. A place that gets free goes to the page first.

## Addresses

The id of a collection, a plan and a row are words of the address. Sorting, filters, days and the chart stand behind the `#`, because a filter can hold a private word. It holds the filters, the days, the sorting, the chosen columns, the length of a page and the chart. Back, reload and a link restore these. The page of a table comes back with Back only. How a board is grouped and "By goal" are not kept. A part that Home cannot read is left out. When the session ends, Home empties the part behind the `#`. Older entries of the browser's history keep theirs.

## Download

The file holds the rows of the filter in force, and the button says how many. Home reads them one answer after the other, shows how far it is and builds the file in the browser, up to 10,000 rows. A change of the collection begins the reading again once, and after a second one Home gives no file and says why. For more, the button says that an assistant can export them.
Every declared field is in the file, and nothing that the server adds. A file is given only when every row was read. Text that a spreadsheet would run as a formula is written as text. A spreadsheet in another country can cut the file at a semicolon, so a formula sign also counts after a semicolon, a tab or a new line inside a text, and every value stands in quotation marks. The reading stops when the person leaves the page.

## Release

`EXOMEM_CLOUD_COLLECTIONS_ENABLED` hides these pages, their routes and every way to them until they have answered from a Cloud memory and the owner of the product has approved them. It is `true` for everyone, or a list of account IDs, like the switch of Library, and it counts only where Library is on, because Library leads to these pages. Library can so be checked and opened first.
A wrong "off" delays pages that people do not have today. The switch is removed once the pages are on for everyone.
