## ADDED Requirements

### Requirement: The gateway gives a cell a pass for upload links

For each request of a person's app to a cell with uploads that `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS` names, the gateway SHALL send a fresh pass in the header `Evermatter-Upload-Page`.
The pass SHALL be encrypted and authenticated, have at most 320 lowercase letters and digits, and end at least 8,400 seconds after it was made.
The gateway SHALL remove this header from every request that a client sends.

#### Scenario: A person's app calls its memory

- **WHEN** an app with a person's login calls a cell that has uploads and that the setting names
- **THEN** the cell receives a pass that this gateway can open and that shows no id

#### Scenario: A client sends the header itself

- **WHEN** a client sends `Evermatter-Upload-Page`
- **THEN** the cell receives only the gateway's pass, or no such header when the gateway sends none

#### Scenario: A service credential calls

- **WHEN** a service credential calls a cell, or the cell has no uploads
- **THEN** the cell receives no pass

### Requirement: The gateway opens each pass that has not ended

The gateway SHALL open every genuine pass that has not ended, whatever `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS` says.
It SHALL write neither a pass nor a page secret to a log.

#### Scenario: The pass is switched off

- **WHEN** the setting is `off` or absent and a person opens a link from before
- **THEN** new requests carry no pass, and the link still takes its file

### Requirement: One page sends one file by a link

`GET /upload/send` SHALL answer with one page that is the same bytes for every link and is built from `contracts/upload-page-v1.json`.
The page SHALL keep the contract's page rules, sentences, times and headers.
It SHALL run no script and load nothing but its own.

#### Scenario: A file is sent

- **WHEN** a person opens an unused link, picks a file within the limit and sends it
- **THEN** the page shows the state that the cell gives, and "Saved. You can close this page." when the file is saved

#### Scenario: The address gets another link

- **WHEN** the part after `#` changes to another link after a file was picked
- **THEN** the page forgets the file and reads the new link

#### Scenario: Nothing answers before a send

- **WHEN** no server answers and this tab has sent no file
- **THEN** the page says that Evermatter cannot be reached and reads again without an end

#### Scenario: The file is too large

- **WHEN** the picked file is larger than the last `max_bytes` that an answer gave
- **THEN** the page sends nothing and shows the contract's text with that limit

### Requirement: After a send the page speaks only of its own file

Once a tab has sent a file, the page SHALL say that a file arrived or is saved only when the answer to that send is `saved` or `held`.
When that send or a later read is answered `arriving` or `saving`, the page SHALL show the sentence of `unknown`.

#### Scenario: Two tabs send by one link

- **WHEN** a send is answered `arriving`, `saving` or `unknown` because another tab's send runs, and a later read says `saved` or `held`
- **THEN** the page shows "This link has been used. Ask the assistant whether the file was saved."
- **AND** it says at no time that the file arrived

#### Scenario: The other tab's file is not saved

- **WHEN** a send met another tab's send, and a later read says that the link still takes a file
- **THEN** the page offers the send again

#### Scenario: The page is loaded again during its send

- **WHEN** the page is loaded again, or its send gets no answer, and a later read says `saved`
- **THEN** it shows the sentence of `used`, because it cannot know whose file was saved

### Requirement: A page token sends to its own cell only

The gateway SHALL take a page token on `POST /upload` and `GET /upload/send/status`.
It SHALL open the pass before it asks the database, and then require that the login is active and has the same origin as when the pass was made.
It SHALL pass the cell only `evermatter-upload-page:<secret>`, with a proof whose purpose is `upload` for a send and `upload-page-status` for a read.

#### Scenario: The pass is changed or has ended

- **WHEN** a pass was changed, has ended or was made with another key
- **THEN** the answer is `ended` with 410, and neither the database nor a cell is asked

#### Scenario: The login has ended

- **WHEN** the login of a pass was ended before the send
- **THEN** the answer is `ended` with 410 and no cell is asked

#### Scenario: A pass is used with a secret of another cell

- **WHEN** a token joins a genuine pass to a secret that another cell made
- **THEN** only the cell of the pass is asked, and the caller learns nothing about the other cell

### Requirement: The gateway never denies a file that it passed on

Before it has passed on a byte, the gateway SHALL answer a send that cannot run now with `busy` and 503, and a read with `unknown` and 503.
After it has passed on a byte, it SHALL give the cell's answer, and `unknown` with 202 when it has no readable one.

#### Scenario: The cell cannot be reached

- **WHEN** no connection to the cell opens
- **THEN** a send answers `busy` and a read answers `unknown` with 503

#### Scenario: The cell cannot look now

- **WHEN** the cell answers a read with `unknown` and 503
- **THEN** the page gets 503, and a page that sent nothing says that Evermatter cannot be reached

#### Scenario: The server is full or ends

- **WHEN** a send arrives while the gateway has no place for it, drains, or cannot read the login
- **THEN** it answers `busy` with 503 and `Retry-After`

#### Scenario: The cell's answer is lost

- **WHEN** the connection to the cell breaks after a byte of the file went to it
- **THEN** the send answers `unknown` with 202

#### Scenario: The login ends during a send

- **WHEN** the login is ended while the bytes stream and the cell then says `saved`
- **THEN** the send answers `saved`

### Requirement: The gateway passes on only what the contract has

The gateway SHALL show only sentences that the contract has for the state and `again`, and replace any other text of a cell by the contract's own sentence without a change of the state.
It SHALL pass on only the fields of the contract, the HTTP status that the contract gives the state, and `Retry-After` with `busy`. It SHALL never answer a send with 408.

#### Scenario: A cell's answer breaks the contract

- **WHEN** the cell answers with an unknown state, a missing field or a status that the contract does not give the state
- **THEN** a send answers `unknown` with 202, a read answers `unknown` with 503, and nothing of the cell's answer is shown

#### Scenario: A cell words its answer in its own way

- **WHEN** the cell answers `saved` with a sentence that is not the contract's, or with another `again` than the contract's row
- **THEN** the answer is `saved` with the contract's sentence and `again`, and nothing of the cell's sentence is shown

### Requirement: One link does not stop the person's other links

Sends and reads with one pass SHALL be limited to 20 requests a minute, counted before the limit of the login, and to two sends at once.
The gateway SHALL count them by a digest of the pass, whatever secret comes with it, and SHALL store the pass itself nowhere.

#### Scenario: A used link holds sends open

- **WHEN** somebody opens four sends with one pass and sends no byte of a file
- **THEN** two of them answer `busy`, and a send with another pass of the same login starts

#### Scenario: A used link reads without a pause

- **WHEN** somebody sends 60 status reads in a minute with one pass
- **THEN** at most 20 of them are asked, and reads with another pass of the same login are answered

#### Scenario: An honest send

- **WHEN** a person sends one file by the only link in use of its pass, and the page reads its status as often as the contract says
- **THEN** no request of that page is refused by these limits

### Requirement: A send has an hour and a place of its own

A page send that is not complete SHALL end after 60 seconds without a byte, and 3,600 seconds after its request began.
At most 64 page sends SHALL run in one process, and at most four for one tenant. Status reads SHALL have a pool of their own.
Neither SHALL use a slot of the shared pool, unlike other delegated uploads, and both SHALL get the contract's answer when the server is full.
Every other request that carries a body SHALL keep its limit of at most 900 seconds.

#### Scenario: A slow phone

- **WHEN** a send brings bytes steadily for 20 minutes
- **THEN** it is not ended

#### Scenario: A phone that went away

- **WHEN** a send that is not complete brings no byte for 60 seconds
- **THEN** the gateway ends the request to the cell and frees the place

#### Scenario: The save takes longer than a minute

- **WHEN** every byte has arrived and the cell needs 70 seconds to answer
- **THEN** the send gets the cell's answer

#### Scenario: The hour ends

- **WHEN** a send still brings bytes 3,600 seconds after it began
- **THEN** the gateway ends it, answers `unknown` and never 408

#### Scenario: Another route sends a slow body

- **WHEN** a request that is not a page send has not sent its whole body after 900 seconds
- **THEN** it is ended as before

#### Scenario: A release cuts a send

- **WHEN** the gateway stops while the bytes of a send still come
- **THEN** the cell keeps nothing, and the page's next read offers a second send

#### Scenario: Many sends at once

- **WHEN** one tenant has four sends running, with two passes or more
- **THEN** its fifth answers `busy`, and another tenant's send starts
