## ADDED Requirements

### Requirement: Library reads stay bound to the owner

Every Library read SHALL use the session's own owner and tenant and SHALL pass the viewer's Origin, CSRF and tenant checks before a token is minted.
The browser SHALL NOT select a tool, an argument, a cell or a tenant.
The bridge SHALL return only the fields that Library shows.

#### Scenario: A browser names a tool or an extra field

- **WHEN** a request holds a field that its view does not declare
- **THEN** the route refuses it without calling the memory server

#### Scenario: The account changes in another tab

- **WHEN** a read answers for another account than the one on the page
- **THEN** Library clears what it shows and asks the person to sign in again

### Requirement: Library shows the parts of a memory

Library SHALL show the groups "Comes in", "Adds up to", "Guides your apps" and "Ties it together", and the newest pages by day.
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

### Requirement: A list can be read to its end

A list SHALL show the pages of one kind, the last changed first. It SHALL offer the next page while the server has more, and the way back to the one before.
It SHALL say when the answer is incomplete. It SHALL tell an empty list from a failed read.

#### Scenario: More pages exist

- **WHEN** the server gives a continuation
- **THEN** the list offers the next page, and the way back needs no new read

#### Scenario: A list fails

- **WHEN** the read fails or takes too long
- **THEN** the page says so and offers another try, and does not say that nothing is saved

### Requirement: Library reads only on the person's action

Library SHALL load nothing before the person opens it. A search SHALL start only when the person submits it.
Library SHALL NOT repeat a read on a timer. It SHALL send at most three reads at the same time.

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

A search phrase, a title and a vault path SHALL NOT appear in an address.
The record of a read SHALL hold its name, outcome and duration only.

#### Scenario: A person searches in Library

- **WHEN** the person submits a phrase
- **THEN** the address and the server's log do not contain it

### Requirement: A saved page opens from a list

A page SHALL open at an address of its own and show its title, its kind, the day of its last change and its text.
Its text SHALL be shown without running scripts or loading remote pictures. It SHALL say when it is only a part or an excerpt.
The route SHALL read only a memory address, a short id or a path, and SHALL refuse every other address.

#### Scenario: A page links to another page of the memory

- **WHEN** the person presses that link
- **THEN** the other page opens at its own address, and Back returns

#### Scenario: A request names another kind of address

- **WHEN** a request asks to read a brief, a profile view or a skill address
- **THEN** the route refuses it without calling the memory server
