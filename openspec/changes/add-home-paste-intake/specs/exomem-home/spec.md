## ADDED Requirements

### Requirement: Owners can save pasted text from Home

Home SHALL offer a text field beside its file picker. An explicit save SHALL send one non-empty paste of at most 16 KiB UTF-8 to the signed-in owner's writable cell. The route SHALL verify the browser session and CSRF proof, and SHALL derive the tenant, tool, and destination on the server. Home SHALL reject web addresses in literal or Markdown form and raw HTML while the writer cannot safely store web addresses.

#### Scenario: An owner adds a passage

- **WHEN** the owner saves a passage from Home
- **THEN** the cell stores a new Source under the paste kind, which the writer registers on first use
- **AND** if the writer reuses a Source, that Source keeps its original kind
- **AND** Home tells the owner that the stored text can differ and that the file route keeps exact original bytes

#### Scenario: A request names another tenant

- **WHEN** a caller supplies a tenant, cell, or tool in the request body
- **THEN** Home refuses the request before calling the writer

### Requirement: Home reports what happened to a paste

Home SHALL confirm a paste only from a committed or verified-reuse Source receipt, with any available user warnings. Search and graph updates can finish separately. Home SHALL show an unconfirmed state and a next step if it cannot verify custody. Home SHALL send no automatic retry. If new saves are blocked, Home SHALL keep the current owner’s draft and receipt accessible.

#### Scenario: The save response is lost

- **WHEN** Home cannot confirm the writer's outcome
- **THEN** Home keeps the text available and asks the owner to keep a copy of the text
- **AND** Home sends no automatic retry
