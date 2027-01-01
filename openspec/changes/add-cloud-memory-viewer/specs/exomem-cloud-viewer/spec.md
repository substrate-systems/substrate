## ADDED Requirements

### Requirement: Browser reads remain bound to the owner

The viewer SHALL resolve the current session and use only its owner and tenant to mint a short-lived first-party token.
The browser SHALL NOT select a tool, cell, gateway or authorized tenant.
Map, search and read requests SHALL enforce the existing Origin and CSRF checks and strict input shapes.
Responses SHALL prevent caching and referrer disclosure. Tokens SHALL remain on the server.

#### Scenario: A browser supplies another tenant

- **WHEN** a request carries a tenant binding different from its session
- **THEN** the route refuses before minting a token or calling the cell
- **AND** the viewer clears cached content

#### Scenario: The account changes between reads

- **WHEN** another tab changes the signed-in account after the initial map
- **THEN** a later request cannot combine the earlier account's map with the new account's note

### Requirement: Viewer calls use three bounded read operations

The viewer SHALL call only tools that the memory server lists.
The map route SHALL call only `inspect_memory` with the operation `graph.map`.
Search SHALL use ordinary `search_memory` retrieval.
Note reads SHALL use `read_page` and the existing disclosure rules.
Requests and responses SHALL have byte bounds and the existing five-second transport deadline.
The bridge SHALL NOT follow redirects or return arbitrary provider response fields.

#### Scenario: A browser supplies a tool name or extra arguments

- **WHEN** a request includes an undeclared field
- **THEN** the route refuses without calling the cell

#### Scenario: The cell lacks the map command

- **WHEN** the cell returns an unknown-method answer
- **THEN** the viewer reports unavailable state without a fabricated empty vault

### Requirement: Reads start from the person's action

A search SHALL start only when the person submits it, or asks for more results.
The viewer SHALL NOT repeat a failed read on a timer. It SHALL offer a retry, and it MAY read the map once when the person returns to the page.

#### Scenario: A person types a phrase

- **WHEN** the person types in the search field without submitting
- **THEN** the viewer sends no search

#### Scenario: A read fails

- **WHEN** the map cannot be read
- **THEN** the viewer offers a retry and sends no further read by itself while the page stays in view

### Requirement: Graph and retrieval values retain their source meaning

The viewer SHALL preserve complete, partial, empty and unavailable states.
Exact totals SHALL remain null when the source cannot prove them. Drawn counts SHALL describe returned items.
Node references and relation identities SHALL retain the source's values.
Search SHALL use assistant retrieval over titles and text, and note reads SHALL follow admitted references.

#### Scenario: A large map is capped

- **WHEN** eligible notes exceed the drawing limit
- **THEN** the viewer distinguishes the drawn notes from the source's exact or unknown total

#### Scenario: Two relation instances share a spelling

- **WHEN** two admitted definitions use the same relation name
- **THEN** the viewer preserves their distinct identities and descriptions

#### Scenario: Search returns pages and a continuation

- **WHEN** assistant retrieval returns matches with a continuation
- **THEN** each match opens its page by its reference, else by its short id, else by its path
- **AND** the viewer offers the next opaque continuation without discarding existing results

#### Scenario: Search is still warming

- **WHEN** the source's answer carries a notice that it did not search everything, or says that its ranking changed between pages
- **THEN** the viewer shows that results are incomplete instead of claiming that no notes match

#### Scenario: A rule withholds a match

- **WHEN** the source's answer holds an entry for a withheld page
- **THEN** the viewer shows the other matches and says that results are incomplete

#### Scenario: The ranking ends before the matches do

- **WHEN** the source says that more may match and gives no continuation
- **THEN** the viewer says that more notes may match and suggests a narrower phrase

### Requirement: The supplied viewer remains accessible and read-only

The viewer SHALL follow the supplied desktop and phone layouts in both themes.
The note reader SHALL replace the map on phones and desktops. Reduced motion SHALL keep content readable without travel.
The reader SHALL render note text without executing HTML, scripts or unsolicited remote assets.
The phone panel SHALL use the shared peeking and expanded sheet. Graph gestures SHALL support touch pinch as well as mouse controls.
An unreachable view SHALL retain same-account content with its observation time and the drawn retry treatment.
Authorization loss SHALL clear that content instead of retaining it as an unreachable snapshot.

#### Scenario: A note is longer than one answer

- **WHEN** the source returns only the first part of a long text
- **THEN** the reader shows that part with the page's own notes, and says that it is the first part
- **AND** it opens although the source gives no path

#### Scenario: A request names an address that is no page

- **WHEN** a request asks to read an address other than a memory address, a short id or a path, also with white space or a control character around it
- **THEN** the bridge refuses it without calling the memory server

#### Scenario: A rule releases only an excerpt

- **WHEN** the source returns an excerpt instead of the page
- **THEN** the reader shows it and says that only an excerpt is available

#### Scenario: The source leaves out the details of a picture's reading

- **WHEN** the source returns a picture's page without its readings block
- **THEN** the reader shows the page with its recognised text, and says that the details of the reading are not shown

#### Scenario: A note contains executable markup

- **WHEN** an admitted note includes a script or unsafe URL
- **THEN** the reader displays safe content without executing the markup or following that URL
