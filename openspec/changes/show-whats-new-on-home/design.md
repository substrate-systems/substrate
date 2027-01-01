# Design

## Load target and latency

The project's load target is 10,000 tenants. Home already makes stateless gateway calls to the owner's own cell for levels and activity. The notes read is one more call of the same kind. It has its own route, `/api/exomem/cloud/home/whats-new`, because Home refreshes the live route every 30 seconds and the releases do not change while a page is open. Home asks for the notes once per page load, in parallel with the levels and activity reads, so the notes add no serial latency and nothing polls them. The cell answers from memory with at most 20 releases. The dismissal is one indexed single-row update by tenant id, on the same route.

## Decisions

### The cell is the source, Substrate keeps only the dismissal

Notes come from the image that runs, so Home never names a release the cell does not run. Substrate stores the version at which the owner pressed "Got it", nothing else.

### Which releases Home shows

Home shows each release whose version is newer than the dismissed version and not newer than the running version. Before any dismissal, it shows releases dated after the day the cell was created. Version order is semantic-version order of the release strings.

### The dismissal records the version the owner saw

"Got it" posts the running version that Home rendered, not the time. A release that arrives after the page loaded stays new. The route refuses a version that is not a release version string and keeps the higher of the stored and posted versions, so a stale tab cannot bring old notes back.

### The note's author chooses its group

Evermatter's repository writes the group next to the note's title, and the cell serves it. Home keeps no list of titles and guesses nothing from the text. Home accepts a missing or an unknown group, because a cell can run an older or a newer image than Home expects.

A pane that lists every change by day grows with each release and hides what an owner looks for. Four open changes and at most nine rows stay short; on a low screen the pane scrolls. Headings with open titles under each were drawn first and made the pane longer than the list they replaced. The groups have a fixed order, so an owner finds the same row in the same place each time.

### The website reads the new notes file before a release writes it

The monthly email reads each release's `release-notes.json` all or nothing. Schema 3 of that file adds `group` to each note, a text or null. The email accepts schemas 2 and 3 and does not use the group. This must be live before Evermatter's own change to schema 3 merges, because a run on its main can also write the missing file of an older release. Otherwise one unreadable file holds the whole month's email until the website accepts it.
