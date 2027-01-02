## ADDED Requirements

### Requirement: Library reads stay bound to the owner

Every Library read SHALL use the session's own owner and tenant and SHALL pass the viewer's Origin, CSRF and tenant checks before a token is minted.
The browser SHALL NOT select a tool, an argument, a cell or a tenant.
The bridge SHALL return only the fields that Library shows.

#### Scenario: A browser names a tool or an extra field

- **WHEN** a request holds a field that its view does not declare
- **THEN** the route refuses it without calling the memory server

#### Scenario: The account changes in another tab

- **WHEN** a read is refused because the account changed, or answers for another account than an earlier read
- **THEN** Library clears what it shows
- **AND** Home opens again for the account that is signed in, or asks for a sign-in when there is none

### Requirement: Library shows the parts of a memory

Library SHALL show the groups "Comes in", "Adds up to", "Guides your apps" and "Ties it together", and the newest pages by day. The newest pages SHALL be of every kind except sources and evidence.
Each link SHALL lead to a page that exists. What has no page of its own yet SHALL NOT be shown as a link.

#### Scenario: A kind has no pages

- **WHEN** the server counts no page of a kind
- **THEN** Library names no entry for that kind, and a part without any kind says that it has none yet

#### Scenario: A memory is new

- **WHEN** the memory holds no saved page
- **THEN** Library says that nothing is saved yet and how to begin

### Requirement: Library shows only numbers that the memory gives

A count SHALL come from the server's own count. A missing or unavailable count SHALL show no number.

#### Scenario: Sources and evidence share one count

- **WHEN** the server counts sources and evidence as one
- **THEN** neither of them shows a number

#### Scenario: Counts are unavailable

- **WHEN** the server answers that counts are unavailable
- **THEN** Library shows its entries without numbers

### Requirement: A list goes on to its end, or says where it stops

A list SHALL show the pages of one kind, the last changed first. It SHALL offer the next page while the server has more, and the way back to the one before.
It SHALL go on past the number of pages that the server lists to one question.
It SHALL say when it cannot show every page. It SHALL tell an empty list from a failed read.

#### Scenario: More pages exist

- **WHEN** the server gives a continuation
- **THEN** the list offers the next page, and the way back needs no new read

#### Scenario: A kind has more pages than one question lists

- **WHEN** the server ends its answer and says that more pages match
- **THEN** the list goes on with the day where the answer ended, and shows each page once

#### Scenario: One day has more pages than one question lists

- **WHEN** the pages of one day alone exceed what the server lists
- **THEN** the list says that it may not show all of that day, and goes on with the day before

#### Scenario: A search finds more than one question lists

- **WHEN** a search ends and the server says that more pages match
- **THEN** the page asks for a narrower phrase

#### Scenario: A topic's pages belong to it only through something else

- **WHEN** the memory joins a page to a topic by its project, its folder or a tag
- **THEN** the topic's list shows that page too

#### Scenario: A topic also has sources

- **WHEN** a person opens a topic, whose view in the memory holds no sources, evidence or files
- **THEN** the page says that they are not listed there

#### Scenario: A topic's list trails the memory

- **WHEN** the memory says that its view of the topic is stale
- **THEN** the page says that what was saved last may be missing

#### Scenario: A list fails

- **WHEN** the read fails or takes too long
- **THEN** the page says so and offers another try, and does not say that nothing is saved

### Requirement: Library reads only on the person's action

Library SHALL load nothing before the person opens it. A search SHALL start only when the person submits it.
Library SHALL NOT repeat a read on a timer. It SHALL send at most two reads at the same time.

#### Scenario: The person opens another page of Home

- **WHEN** the person opens Overview, Apps or Settings
- **THEN** Home sends no Library read

### Requirement: Loading is visible and steady

Library SHALL show the shape of the page while it loads, and SHALL say after one second that it is still loading.
The entry of each part SHALL be there and usable before its content arrives.

#### Scenario: One part is slow

- **WHEN** one read answers later than the others
- **THEN** the other parts are usable and the slow part keeps its place

### Requirement: Private words stay out of addresses and logs

A search phrase, a page's title and a vault path SHALL NOT appear in an address.
The name of a topic, a project, a kind of entity or a kind that a memory added SHALL NOT appear in the part of an address that a browser sends.
The record of a read SHALL hold its name, outcome and duration only.

#### Scenario: A person searches in Library

- **WHEN** the person submits a phrase
- **THEN** the address and the server's log do not contain it

#### Scenario: A person opens a topic

- **WHEN** the person opens the list of one topic, reloads it or goes back to it
- **THEN** the list opens, and no request's address holds the topic's name

### Requirement: The owner's reading is not an app's activity

Home SHALL NOT show the reads that it makes for the owner as activity of an app.

#### Scenario: The owner has just read in Library

- **WHEN** the person returns from Library to Overview
- **THEN** the activity there names no read that Home made
- **AND** it does not say that there was no activity when it left reads out and nothing else is listed

#### Scenario: The owner has just saved in Home

- **WHEN** the person saves a text in Home and opens Overview
- **THEN** that save counts as the last save

### Requirement: A saved page opens from a list

A page SHALL open at an address of its own and show its title and its text. It SHALL show its kind and the day of its last change when the answer gives them, and no kind otherwise.
A page that the memory names only by its path SHALL stand in a list without a link.
Its text SHALL be shown without running scripts or loading remote pictures. It SHALL say when it is only a part or an excerpt.
The route SHALL read only a memory address, a short id or a path, and SHALL refuse every other address.

#### Scenario: A page is gone

- **WHEN** a person opens the address of a page that the memory no longer has
- **THEN** Home says that it could not be found, and does not offer another try

#### Scenario: A page links to another page of the memory

- **WHEN** the person presses that link
- **THEN** the other page opens at its own address, and Back returns

#### Scenario: A request names another kind of address

- **WHEN** a request asks to read a brief, a profile view or a skill address, also with white space or a control character around it
- **THEN** the route refuses it without calling the memory server

### Requirement: A page reads without the memory's notation

Where a page uses the memory's own notation, its text SHALL read without it: the label of a line stands beside the line, the name of another page stands without brackets, and the tags and the anchor after a labelled line are left out. Text copied from a file SHALL keep every sign.

#### Scenario: An assistant wrote the page

- **WHEN** a page holds the line `- [open_question] Which tail does [[Kites/Red kite]] need? #kites ^tail`
- **THEN** it shows "Open question" and "Which tail does Red kite need?"
