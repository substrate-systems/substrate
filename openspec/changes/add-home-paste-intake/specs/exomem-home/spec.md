## ADDED Requirements

### Requirement: Owners can save pasted text from Home

Home SHALL offer a text field beside its file picker. An explicit save SHALL send one non-empty paste of at most 16 KiB UTF-8 to the signed-in owner's writable cell. The route SHALL verify the browser session and CSRF proof, and SHALL derive the tenant, tool, and destination on the server. Home SHALL reject HTTP(S) schemes in a paste while the writer cannot safely store web addresses.

#### Scenario: An owner adds a passage

- **WHEN** the owner saves a passage from Home
- **THEN** the cell stores a new Source under the paste kind, which the writer registers on first use
- **AND** if the writer reuses a Source, that Source keeps its original kind
- **AND** Home tells the owner that the stored text can differ and that the file route keeps exact original bytes

#### Scenario: A request names another tenant

- **WHEN** a caller supplies a tenant, cell, or tool in the request body
- **THEN** Home refuses the request before calling the writer

### Requirement: Home reports what happened to a paste

Home SHALL confirm a save only from a committed Source receipt or a receipt that verifies reuse of a previously stored Source. Home SHALL disclose writer warnings. The receipt describes custody. Search and graph updates can finish separately. A timeout, missing receipt, or unreadable result SHALL show an unconfirmed save and a next step. Home SHALL NOT automatically repeat a save.

#### Scenario: The save response is lost

- **WHEN** Home cannot confirm the writer's outcome
- **THEN** Home keeps the text available and asks the owner to keep a copy of the text
- **AND** Home sends no automatic retry
