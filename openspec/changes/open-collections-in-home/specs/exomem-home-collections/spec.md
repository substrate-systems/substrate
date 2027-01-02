## ADDED Requirements

### Requirement: Collection reads stay bound to the owner

Every read SHALL pass the checks of Library's reads before a token is minted.
The browser SHALL name only a collection's id, fields, a row's id and listed operations. The bridge SHALL refuse any other form and SHALL send no SQL. The memory server SHALL refuse a field that the collection does not have.

#### Scenario: A browser names another operation

- **WHEN** a request holds an operation, or a field name or a value in a form that the read does not allow
- **THEN** the route refuses it without calling the memory server

### Requirement: Any collection opens as a table

A collection SHALL open with the columns that its own fields give. A person SHALL be able to sort it, filter it, choose its days and its columns, and go through its pages.
The memory server SHALL sort and filter all rows, and not only those on screen.

#### Scenario: A collection has fields that nobody planned for

- **WHEN** a person opens a collection with unknown field names
- **THEN** the table shows a sensible name column and further columns by the types of the fields

#### Scenario: A day stands beside a word

- **WHEN** a table shows a column of days and a column of words next to it
- **THEN** there is room between the two, and the day is shown whole on a phone and on a PC

#### Scenario: A person types in the field that finds rows

- **WHEN** a person types a part of a name and pauses, without pressing Enter
- **THEN** the table shows the rows with that name, the field keeps the focus, and Back leaves the search in one step

#### Scenario: The collection changes while a person reads it

- **WHEN** the server refuses the continuation of an older state
- **THEN** the table starts again at its first page and says so

#### Scenario: Rows are too large for one answer

- **WHEN** the server gives fewer rows than a page asks for, or one row in parts
- **THEN** the table shows whole rows, and the next page goes on exactly after the last one

### Requirement: A table opens in an order that a person knows

Until a person chooses an order, a collection SHALL open with the newest day of its first date first, or by name where it has no date, and a plan by name. Until a person chooses the columns, that day SHALL stand directly after the name. The table SHALL mark the column that orders it when that column is in the table.

#### Scenario: The memory needs too long for an order that nobody chose

- **WHEN** a person opens a collection and the server needs too long for its first order
- **THEN** the rows show in the order of the server, and no column is marked

### Requirement: Numbers come from the memory

Every total, group and sum of a collection SHALL be the server's own for the filter in force. Home SHALL NOT count the rows of a collection that it holds.
The groups of a plan SHALL be counted by Home from the items that it read, and Home SHALL say so when these are not all.

#### Scenario: A chart is open with a filter

- **WHEN** a person filters a collection
- **THEN** the chart and the table give numbers for the same rows

#### Scenario: A person chooses a bar

- **WHEN** a person chooses a bar
- **THEN** the table lists the rows that the bar stands for, with the filters and days in force, and the total of a bar that counts items is the number of the bar, except for a bar by a field with times

#### Scenario: A person chooses a bar by a field with times

- **WHEN** the table opens with the days of such a bar
- **THEN** the page says that the table goes by the written day and that a bar, which needs the time zone of each time, can give another number

#### Scenario: Two words begin with the same number

- **WHEN** a person filters by "5 mg", or chooses its bar, and the field also holds "5 ml"
- **THEN** the table lists only the rows with "5 mg"

#### Scenario: The memory cannot give every group

- **WHEN** the server says that it left groups out
- **THEN** Home offers no chart of that field and says why

### Requirement: A chart is offered only when it fits

Home SHALL choose the first chart by what is counted and what it is grouped by. A chart that does not fit SHALL be visible, SHALL NOT be usable and SHALL say why.
A chart by time SHALL say how many items of the collection have no day that it can draw.

#### Scenario: A field has many long names

- **WHEN** a person groups by a field with more than seven values
- **THEN** ranked bars show twelve at a time, and every bar keeps the same scale

#### Scenario: A sum would mix currencies

- **WHEN** the rows of a collection name more than one currency, or only some of them name one, and none is chosen
- **THEN** Home offers no sum, average, lowest or highest, asks for a currency, and its filter offers the whole currencies

### Requirement: A plan reads as a line through time

A plan SHALL open with its items as done, late, under way, waiting, next, without a date, ideas and areas, with today between them. Items that were put away SHALL count with the others. It SHALL also open as a timeline, a board and a table.
The list of plans SHALL show each plan's own next step and SHALL NOT mix the items of several plans.

#### Scenario: An item has no date

- **WHEN** an item has no date
- **THEN** it stands under "No date yet", and the timeline says how many have none

#### Scenario: A plan was finished and put away

- **WHEN** every item of a plan is completed and archived
- **THEN** the plan shows them as done, and not as an empty plan

### Requirement: Private words stay out of addresses and logs

A filter, a searched word and a value of a row SHALL NOT appear in the part of an address that a browser sends, nor in a log. When the session ends, Home SHALL take them out of the address that the browser shows.

#### Scenario: A person filters and reloads

- **WHEN** a person filters a collection and reloads the page
- **THEN** the same view opens, and no request's address holds the filter

### Requirement: A download holds exactly the rows that it names

The button SHALL say how many rows the filter finds. Home SHALL give the file only when it holds every one of them, with every declared field.
A text that a spreadsheet would run as a formula SHALL be written as text, whether the spreadsheet cuts the file at a comma, a semicolon or a tab.

#### Scenario: A read fails during the download

- **WHEN** one page of rows cannot be read
- **THEN** Home gives no file and offers another try

### Requirement: Opening, failed and empty are told apart

The name of the collection and the way back SHALL show at once. Home SHALL show the shape of the page while it loads, and SHALL tell an empty collection from a failed read.

#### Scenario: A collection holds no rows

- **WHEN** the server gives no rows and no filter is in force
- **THEN** the page says that nothing is saved here yet

### Requirement: A value stands as it was saved

Home SHALL show a number with its own digits and SHALL round only an average. Of the fixed words, only one of three or more small letters, also with underscores between them, SHALL get a capital and spaces. Two bars or two choices SHALL NOT read the same.

#### Scenario: A small dose and a blood group

- **WHEN** a row holds the number 0.125 and the fixed word "O-"
- **THEN** the table, the page of the row and a filter show 0.125 and "O-"

### Requirement: Library names what is tracked

Library SHALL show the first collections and plans by name with the memory's own numbers, and SHALL lead to them and to both lists.

#### Scenario: A memory has more collections than Library shows

- **WHEN** the memory holds more collections or plans than fit
- **THEN** Library leads to the list of all

#### Scenario: The memory does not give the list

- **WHEN** the server refuses the list, or could not read some collections and names none
- **THEN** Library says that they could not be read, and not that there are none

#### Scenario: Collections and Plans are not on for the account

- **WHEN** only Library is on for the account
- **THEN** nothing in Home leads to Collections and Plans, and Home does not ask the memory for them
