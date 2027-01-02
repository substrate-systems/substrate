## ADDED Requirements

### Requirement: Each change of a cell's image is recorded

The database SHALL write one line, in the changing transaction, for each change of a cell's own image, of the image reported for a cell, of the release image and of the last good image. A line SHALL hold the time by the database clock, the subject, the cell where the subject is a cell's image, the old image, the new image and the role that connected. An update that changes no image SHALL write no line.

#### Scenario: The release image changes

- **WHEN** the web app's role sets the release image to another image
- **THEN** one line names the subject `release`, the old image, the new image and the web app's role

#### Scenario: One cell's image changes

- **WHEN** the web app's role sets, replaces or clears a cell's own image
- **THEN** one line names the cell, the old image and the new image, and a missing image is empty

#### Scenario: The controller reports another image

- **WHEN** the controller's role stores an observed image, or a last good image, that differs from the stored one
- **THEN** one line names the old image, the new image and the controller's role

#### Scenario: A status update changes no image

- **WHEN** the controller's role updates a cell's readiness and leaves its image as it is
- **THEN** no line is written

### Requirement: Only the schema owner writes the record of image changes

The database SHALL refuse every insert, update, delete and truncate on the record of image changes by any role except the schema owner, whatever select, insert, update, delete and truncate rights the role holds. The web app's, the controller's and the gateway's roles SHALL hold no right on it.

#### Scenario: A service role alters the record

- **WHEN** the web app's, the controller's or the gateway's role inserts, updates, deletes or truncates lines
- **THEN** the database refuses the statement and the record is unchanged

#### Scenario: A service role forges a line with the recording routine

- **WHEN** a service role attaches the recording routine to a trigger on its own table
- **THEN** the database refuses the statement

### Requirement: An image change without its line fails visibly

An image change SHALL fail when its line cannot be written, and the error SHALL name the record. The stored image SHALL stay as it was. An update that changes no image SHALL NOT depend on the record.

#### Scenario: The record cannot take a line

- **WHEN** the record is not writable and the web app's role changes an image
- **THEN** the statement fails with an error that names the record, and the stored image is unchanged
- **AND** a status update that changes no image still succeeds
