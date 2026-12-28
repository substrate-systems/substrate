## MODIFIED Requirements

### Requirement: Sensitive routes are protected from automatic capture

Private Exomem routes SHALL emit no analytics events, to PostHog or to Vercel. A person who comes to one from a measured public page SHALL get a new document, so that the private page runs without analytics. Only the sign-in page keeps the document: there, analytics SHALL stop for good before the page shows and before an address or a code is sent or stored. Routes that render claim tokens or account email SHALL reject autocapture while retaining audited pageviews and deliberate events.

#### Scenario: Event belongs to a private Exomem route

- **WHEN** an event's current URL or event URL is a private Exomem path
- **THEN** the event is dropped before transmission

#### Scenario: A person goes from a public page to sign-in and back

- **WHEN** a person submits an address on the landing, or opens the sign-in page from a public page
- **THEN** no request goes to either service from then on in that document, also after the way back to a public page and when the document closes
- **AND** the events that still waited are dropped

#### Scenario: A person goes on from sign-in to another private page

- **WHEN** a document that measured a public page before sign-in comes to another private page
- **THEN** the browser loads that page in a new document

#### Scenario: Sensitive text is rendered on a measured route

- **WHEN** `/account` or `/endstate/claim/[token]` is active
- **THEN** PostHog autocapture is disabled for that URL
- **AND** deliberate events contain no rendered credential or account email

#### Scenario: Session replay is considered

- **WHEN** secret-bearing surfaces are not independently block-listed and verified
- **THEN** session replay remains disabled
