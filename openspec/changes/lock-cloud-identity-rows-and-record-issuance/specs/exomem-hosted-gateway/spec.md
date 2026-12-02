## ADDED Requirements

### Requirement: The gateway admits a download ticket only with its stored row

The web app SHALL store one row for each download ticket that it signs. The row SHALL name the ticket's token family, grant, path digest and expiry. The gateway SHALL refuse a ticket that has no matching unexpired row, whatever its signature says. The database SHALL refuse every update of a ticket row that the schema owner does not run, and every insert of a row whose grant is not its token family's grant. Every ticket row insert SHALL write an issuance record.

#### Scenario: A signed ticket has no row

- **WHEN** a request presents a ticket with a valid signature and no matching row
- **THEN** the gateway refuses the request before it contacts a cell
- **AND** the answer does not say which check failed

#### Scenario: A signed ticket has its row

- **WHEN** a signed-in owner asks for a download and follows the redirect inside the ticket's life
- **THEN** the web app has stored the ticket's row before it answers
- **AND** the gateway serves the download as before

#### Scenario: A row for another ticket does not admit

- **WHEN** a ticket's token family, grant, path digest or expiry differs from every stored row
- **THEN** the gateway refuses the request

#### Scenario: The web app's role changes a ticket row

- **WHEN** the web app's role updates a ticket row, with or without an update right on the table
- **THEN** the database refuses the statement

#### Scenario: Two tickets carry the same authority

- **WHEN** the web app signs a second ticket with the same token family, path digest and expiry
- **THEN** the two tickets share one row and one issuance record

#### Scenario: A ticket row names another tenant's family with the inserting role's own grant

- **WHEN** the web app's role inserts a ticket row with another tenant's token family and a grant of its own
- **THEN** the database refuses the insert and no row exists for the gateway to match

#### Scenario: A ticket row is inserted

- **WHEN** the web app stores a ticket row
- **THEN** the issuance log gains one record that names the row, its token family, the family's grant, and the tenant, user and expiry that follow from that grant
- **AND** the record holds no path and no path digest

#### Scenario: The row check adds no round trip

- **WHEN** the gateway serves a download request, or one byte range of it
- **THEN** it runs as many database statements as it ran before this requirement

#### Scenario: Expired ticket rows are pruned

- **WHEN** the scheduled maintenance runs
- **THEN** it deletes a bounded batch of expired ticket rows

#### Scenario: A ticket signed before the web app stored rows

- **WHEN** the gateway starts to require rows at least one maximum ticket lifetime after the web app started to store them
- **THEN** no ticket that is still inside its life is refused for a missing row
