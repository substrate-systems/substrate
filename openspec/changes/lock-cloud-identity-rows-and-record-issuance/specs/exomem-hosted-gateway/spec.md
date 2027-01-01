## ADDED Requirements

### Requirement: The gateway admits a browser ticket only with its stored row

The web app SHALL store one row for each browser ticket that it signs. The row SHALL name the ticket's token family, path digest and expiry. The gateway SHALL refuse a browser ticket without a matching unexpired row. The database SHALL refuse every update of a browser ticket row that the schema owner does not run. Each insert of a browser ticket row SHALL write an issuance record.

#### Scenario: A signed browser ticket has no row

- **WHEN** a request presents a browser ticket with a valid signature and no matching row
- **THEN** the gateway refuses the request before it contacts a cell
- **AND** the answer does not say which check failed

#### Scenario: A signed browser ticket has its row

- **WHEN** a signed-in owner asks for a download and follows the redirect before the browser ticket expires
- **THEN** the web app has stored the browser ticket's row before it answers
- **AND** the gateway serves the download as before

#### Scenario: The gateway redeems an agent ticket without a row

- **WHEN** a request meets the agent ticket checks in `fetch-cloud-originals-with-a-ticket`
- **THEN** the gateway serves the download without looking up or storing a ticket row

#### Scenario: A row for another browser ticket does not match

- **WHEN** a browser ticket's token family, grant, path digest or expiry differs from every stored row
- **THEN** the gateway refuses the request

#### Scenario: The web app's role tries to change a browser ticket row

- **WHEN** the web app's role updates a browser ticket row, with or without an update right on the table
- **THEN** the database refuses the statement

#### Scenario: Two browser tickets carry the same authority

- **WHEN** the web app signs a second browser ticket with the same token family, path digest and expiry
- **THEN** the two browser tickets share one row and one issuance record

#### Scenario: The web app stores a browser ticket row

- **WHEN** the web app stores a browser ticket row
- **THEN** the issuance log gains one record that names the row, its token family, and the grant, tenant, user and expiry that follow from that family
- **AND** the record holds no path and no path digest

#### Scenario: The browser ticket check adds no round trip

- **WHEN** the gateway serves a download or a byte range with a browser ticket
- **THEN** it runs as many database statements as it ran before this requirement

#### Scenario: Scheduled maintenance removes expired browser ticket rows

- **WHEN** the scheduled maintenance runs
- **THEN** it deletes a bounded batch of expired browser ticket rows

#### Scenario: The web app signed a browser ticket before it stored rows

- **WHEN** the gateway starts requiring rows after the web app has stored them for at least one maximum browser ticket lifetime
- **THEN** the gateway refuses no unexpired browser ticket for lack of a row
