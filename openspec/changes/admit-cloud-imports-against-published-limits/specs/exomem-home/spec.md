## MODIFIED Requirements

### Requirement: Home checks a folder import before it creates one

Before Home creates an import, the dialog SHALL show the selection's file count and bytes beside each limit it can measure. It SHALL show the exact encrypted size, the browser's free space for this site, and the vault's free space with the age of that reading. When other accounts' kept copies use this browser's space, it SHALL show their files and bytes and offer to discard them.
When the cell has published the admission limits (`max_members`, `reserve_bytes`, `space_factor` and `max_storage_gib`), the dialog SHALL also show the archive's entry count against the published maximum. The archive holds one entry per selected file plus the series file; implicit parent folders SHALL NOT add entries. It SHALL show the growth estimate, which includes the vault's current content, against the cap, both computed by the function that admission uses. When the estimate needs more than the vault's current size, the dialog SHALL say that the vault's storage grows to about the clamped target. Home SHALL need `import_growth_deadline_seconds` only to state the bound on the wait for growth.
Home SHALL refuse to start in four cases: the browser reports less free space than the exact encrypted size, the entry count exceeds the published maximum, the unscaled empty-vault lower bound exceeds the cap, or the exact encrypted size exceeds the published `max_parts × part_bytes`. A vault reading whose free space, less the published reserve, is below the selection's bytes SHALL produce a warning only, because the reading can be stale. With published limits, Home SHALL give that warning only when the growth estimate is above the clamped target, because otherwise the vault grows for the import.
When the cell has published no limits, the dialog SHALL say that limits are not published and that the cell checks during the import. When Home could not read the import route, it SHALL say that the limits could not be read. It SHALL NOT substitute a built-in value for a limit.
By default, the selection SHALL leave out hidden items and the items that the folder's own `.gitignore` files exclude. The dialog SHALL show the files and bytes left out for each reason. It SHALL let the owner bring back the gitignored items; hidden items SHALL stay out. When a `.gitignore` file is too large to read as rules, the dialog SHALL say that its rules are not applied.
Home SHALL NOT enforce the cell's path or name limits; the cell keeps enforcing them.

#### Scenario: The encrypted copy cannot fit in the browser

- **WHEN** the browser's free space is smaller than the exact encrypted size of the selection
- **THEN** the dialog shows both measured values and offers no start
- **AND** no import is created

#### Scenario: The vault reading shows too little free space

- **WHEN** the last vault reading has free space, less the published reserve, below the selection's bytes
- **AND** the limits are unpublished, or the growth estimate is above the clamped target
- **THEN** the dialog warns with the free bytes, the reserve and the age of the reading
- **AND** the owner can still start the import

#### Scenario: The folder holds hidden and gitignored items

- **WHEN** the owner chooses a folder with hidden items and items that its `.gitignore` files exclude
- **THEN** the dialog shows the files and bytes left out for each reason
- **AND** turning the gitignore reason on adds its items to the selection and to the declared totals
- **AND** the hidden items stay out

#### Scenario: The folder has more members than the cell accepts

- **WHEN** the selection's archive entries exceed the published maximum
- **THEN** the dialog shows both numbers and offers no start
- **AND** no import is created

#### Scenario: The import needs more storage than the vault has

- **WHEN** the need is above the vault's current size and within the published cap
- **THEN** the dialog says that the vault's storage grows to about the needed size
- **AND** the owner can start the import

#### Scenario: The import cannot fit within the cap

- **WHEN** the unscaled empty-vault lower bound is above the cap
- **THEN** the dialog shows the need and the cap and offers no start

#### Scenario: The encrypted copy exceeds the upload ceiling

- **WHEN** the exact encrypted size is above the published `max_parts × part_bytes`
- **THEN** the dialog shows both sizes and offers no start
- **AND** no import is created and the vault does not grow

#### Scenario: The cell has published no limits

- **WHEN** the cell's limits are unpublished
- **THEN** the dialog says that limits are not published and that the cell checks during the import
- **AND** it shows no member or storage limit

### Requirement: Home shows the space that staged originals take

When an adopt import has staged its files on a cell without the filer, Home SHALL show the staged bytes beside the vault's last reading and its age. The staged bytes SHALL come from the count that the import Job reported to C5. When an import has no recorded count, Home SHALL say that the staged size is not recorded, and it SHALL NOT show the declared size in its place. Home SHALL say that filing makes separate copies, and it SHALL offer the existing removal of the staged originals. On a cell with the filer, the filing view takes this place.

#### Scenario: An import has staged its files

- **WHEN** an adopt import on a cell without the filer reaches `done` with a recorded staged count
- **THEN** the dialog shows the staged bytes from the Job's report beside the vault reading
- **AND** it offers to remove the staged originals

#### Scenario: An older import has no recorded count

- **WHEN** an import finished before the counts existed
- **THEN** Home says the staged size is not recorded and shows no declared size as staged

## ADDED Requirements

### Requirement: Home shows the wait while the vault's storage grows

When an import waits for the vault's storage to grow, Home SHALL say that the storage is growing to about the required size, in the dialog and on the Home row. Home SHALL keep reading the import until it reports `key_ready`, fails or ends. Home SHALL NOT stop waiting before the published `import_growth_deadline_seconds`. It SHALL read that bound from the published limits, never from a constant. When the import fails with `IMPORT_STORAGE_UNAVAILABLE` or `IMPORT_STORAGE_NO_ROOM`, Home SHALL show a content-free reason with the code and the import ID.

#### Scenario: The volume is growing

- **WHEN** an import has `required_storage_bytes` and `storage_ready` is false
- **THEN** Home says the vault's storage is growing to about that size
- **AND** it does not show the import as stalled

#### Scenario: The volume does not grow

- **WHEN** the import fails with `IMPORT_STORAGE_UNAVAILABLE`
- **THEN** Home shows the reason, the code and the import ID, and offers to start a new import

### Requirement: Home shows each admission refusal with its limit

When creation or prepare-upload returns `IMPORT_TOO_MANY_FILES`, `IMPORT_STORAGE_LIMIT` or `IMPORT_PARTS_LIMIT`, Home SHALL map the code to a fixed reason and a next step. It SHALL show the typed `limit` value and the requested amount. The text SHALL NOT contain a file name or a path.

#### Scenario: The server refuses what the preflight allowed

- **WHEN** admission returns `IMPORT_TOO_MANY_FILES` because the preflight used a stale limit
- **THEN** Home shows the reason with the limit and the requested count
- **AND** it offers to choose a smaller folder
