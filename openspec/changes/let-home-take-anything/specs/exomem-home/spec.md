## ADDED Requirements

### Requirement: Home accepts files, folders and zips from any device

Home's import SHALL accept one or more files, a folder, or zips, chosen by drag-and-drop or by picker, in a desktop or phone browser.

#### Scenario: A person adds photos from a phone

- **WHEN** a person on a phone browser chooses twelve photos from the photo library
- **THEN** the preflight shows twelve files and their total size, and the import sends them

### Requirement: Home points to how to get an export

Home's import drop zone SHALL show where to get an export from ChatGPT, Claude, Evernote, Gmail and Google Photos, and link to the docs section that gives each one's steps.

#### Scenario: A person looks for an export

- **WHEN** the import drop zone shows with nothing chosen
- **THEN** it names the supported apps and links to the docs section on bringing exports

### Requirement: Home expands zips in the browser

A file whose name ends in `.zip` SHALL be expanded in the browser into a folder named after the zip, streamed without loading the whole zip into memory. An entry that is encrypted or uses an unsupported compression method SHALL be left out and listed with its reason in the preflight. Other archive-like formats, such as `.docx` and `.epub`, SHALL be sent as files.

#### Scenario: A person drops a zip and two loose files

- **WHEN** a person drops `notes.zip` and two PDFs on Home
- **THEN** the preflight counts the zip's entries under `notes/` plus the two PDFs, and lists any entry it left out with its reason

### Requirement: Home asks the cell to file an import and states its origin

Home SHALL write the series file with `"filing": "cell"` and an `origin` holding the person's optional label, the device family and the browser family. The device and browser family SHALL each be one value from a fixed set taken from the browser's client hints, else `other`. Members SHALL carry each file's last-modified time. A single folder or zip SHALL keep its own name as the collection name; the label SHALL NOT name one. Home SHALL NOT offer to include hidden files on this route.

#### Scenario: A labelled upload

- **WHEN** a person types "Notion export" in "Where is this from?" and imports a folder named `Workspace`
- **THEN** the series file carries the label in its origin, the device and browser family and `"filing": "cell"`, and the collection is named `Workspace`

#### Scenario: Loose photos with a label

- **WHEN** a person types "My phone" in "Where is this from?" and imports twelve loose photos
- **THEN** the series file carries "My phone" in its origin only and names no collection, so the cell names the collection after the import

### Requirement: Home shows what the cell filed

After the upload, Home SHALL read the cell's filing view and show its state: working with the filed and remaining counts, paused with its reason and, when the person can act, the next step, done, or unknown. It SHALL show a time left only when the cell reports a rate, labelled "at the measured rate". When filing is done, Home SHALL show the filed count, the skipped duplicates, and each left-out file with its reason.

#### Scenario: Filing finishes without an assistant

- **WHEN** the cell reports `done` for an import of 40 files, 38 filed and 2 left out
- **THEN** Home shows 38 filed and lists the 2 left-out files with their reasons, and asks for no assistant step

### Requirement: Home says how many items of an app export it found and how many are in

While an import files or is paused, Home SHALL say how many items of an app export the filing view found. When filing is done, Home SHALL lead with how many are in the person's Evermatter, also when none is, then say what could not be read, was left out or was not read to its end. It SHALL say that items are in only for a finished import. Each number SHALL name its unit: the format's items, or files. Without such counts Home SHALL show the file counts alone.

#### Scenario: An export finishes with one unreadable conversation

- **WHEN** the filing view is `done` with 30 ChatGPT conversations, 29 of them in the vault and 1 failed, and with 4 left-out entries, 3 of them files
- **THEN** Home leads with "29 of 30 ChatGPT conversations are in your Evermatter", says "1 ChatGPT conversation could not be read" and "3 other files left out", and shows the filed files below

#### Scenario: No item is in

- **WHEN** the filing view is `done` with 4 Evernote notes and none of them in the vault
- **THEN** Home leads with "None of the 4 Evernote notes are in your Evermatter"

#### Scenario: A server of an earlier version

- **WHEN** the filing view carries no counts of an export
- **THEN** Home shows the filed files as before and names no export

### Requirement: Home names the unit of the left-out total only when the view gives it

When filing is done, Home SHALL take the number of left-out files from the filing view's count. Without that count Home SHALL show the left-out total with no unit.

#### Scenario: The view does not say how many left-out entries are files

- **WHEN** the filing view is `done` with 3 left-out entries and no count of the files among them
- **THEN** Home says "3 left out" and never "3 files"

### Requirement: The end of filing is announced

Home SHALL keep one status region in the import dialog through all filing states, and change its text only.

#### Scenario: Filing ends while the dialog is open

- **WHEN** the filing view goes from `working` to `done`
- **THEN** the status region that said "Filing" is still on the page and holds the finished sentence

### Requirement: Home falls back on a cell without the filer

When the cell does not offer the filing view, Home SHALL show that the files are staged and SHALL offer the assistant prompt it shows today.

#### Scenario: An older cell

- **WHEN** the cell refuses the filing view
- **THEN** Home shows that the files are staged and offers the assistant prompt
