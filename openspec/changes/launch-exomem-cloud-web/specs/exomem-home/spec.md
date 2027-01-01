## MODIFIED Requirements

### Requirement: Portability and account controls are understandable and safe

Home SHALL provide service status, billing source/status, sign-out, self-serve export and product-scoped deletion. Home SHALL NOT offer a control whose route cannot reach the tenant's cell. Destructive deletion MUST use a fresh single-use confirmation and distinguish queued work from completed destruction.

#### Scenario: Home offers no control that cannot reach the tenant's cell

- **WHEN** a ready Cloud tenant opens Home and uses every control on it
- **THEN** no request goes to a route that reaches only Hosted cells

#### Scenario: Owner requests export

- **WHEN** an owner wants a portable export
- **THEN** Home starts the self-serve export and does not tell the owner to ask support

#### Scenario: The cell cannot start an import

- **WHEN** the cell's desired state is read-only or stopped
- **THEN** Home offers no action to start a new import
- **AND** an existing import keeps its status and supported cancellation or removal actions

#### Scenario: Owner starts deletion

- **WHEN** an owner initiates deletion
- **THEN** Home explains that Exomem data will be removed for good, sends a fresh confirmation, and does not delete on the first click
- **AND** the page behind that confirmation says that unrelated products remain
- **AND** it tells the owner to export first only where an export is offered

#### Scenario: Deletion is still destroying storage

- **WHEN** the cell is sealed but external destruction is pending
- **THEN** Home says deletion is in progress and offers no capture/recall surface

### Requirement: Exomem Home reflects service state honestly

The signed-in Home surface SHALL render one of preparing, awaiting-payment, ready, degraded, suspended, deletion-pending, or deleted states from authoritative control-plane data. It MUST NOT display the ready view before the tenant's cell passes readiness. Awaiting-payment SHALL come from the one shared definition of an entitlement that awaits its first payment.

#### Scenario: Tenant is provisioning

- **WHEN** the owner's cell is not yet ready
- **THEN** Home shows plain-language deterministic progress, polls a content-free status route, and exposes the support reference

#### Scenario: Tenant is awaiting payment

- **WHEN** the owner redeemed a paid invitation and the first payment is outstanding
- **THEN** Home says that the place is reserved and offers one Subscribe action
- **AND** Home does not show the ready view

#### Scenario: Tenant is ready

- **WHEN** the entitlement and the cell's readiness both permit service
- **THEN** while no app is connected, the apps to connect stand first on Overview, before the way to Settings
- **AND** each of them opens the steps that connect it, where the way without a plugin gives the tenant's Cloud connector address

#### Scenario: Tenant is suspended

- **WHEN** manual or entitlement suspension is active
- **THEN** Home explains the available recovery and account actions, and never attempts to route around suspension
- **AND** where an export is offered, the notice about an ended or suspended memory leads to it, and elsewhere it promises none

#### Scenario: Owner is signed in to another account than they expect

- **WHEN** Home shows that the memory awaits payment, is being prepared or is being deleted
- **THEN** it shows the email of the signed-in account

### Requirement: Home names a signed-in app that has gone quiet

While the cell serves app calls, the row "Connection" on a signed-in app's panel, and the pane behind it, SHALL read "not used since `<date>`" and "reconnect it in the app if that’s unexpected" once its last recorded use is 72 hours old, computed at render time. Home SHALL NOT make this claim without a readable last use, and the line SHALL NOT sign the app out, send an email or add a query.

#### Scenario: Signed-in app unused for three days

- **WHEN** a signed-in app's last recorded use is 72 hours or more ago
- **THEN** the row and the pane read "not used since `<date>`" and "reconnect it in the app if that’s unexpected", in the pane instead of "used `<date>`"

#### Scenario: Weekend gap

- **WHEN** a signed-in app's last recorded use is three calendar days ago but less than 72 hours ago
- **THEN** the pane reads "used `<date>`" and the row makes no quiet claim

#### Scenario: No recorded use

- **WHEN** a signed-in app has no recorded last use
- **THEN** the row and the pane say nothing about use and make no quiet claim

#### Scenario: Cell serves no calls

- **WHEN** the cell is paused, suspended or otherwise not serving app calls
- **THEN** the pane reads "used `<date>`" and neither it nor the row makes a quiet claim, since the gateway records no use while it refuses calls

#### Scenario: Not signed in

- **WHEN** the row reads "Signed out" or "Sign-in unknown"
- **THEN** the row and the pane keep that state's copy, whatever the last use

### Requirement: Home's app rows say whether each app can still reach the Exomem

The row "Connection" on each connected app's panel SHALL say whether the app
can still reach the Exomem, computed at render time from the database:
"Connected" while a token family under the grant holds a usable credential,
else "Signed out". The pane behind the row SHALL add the day the last live
family ended and the remedy "open `<app>` and connect again". A state that
cannot be read SHALL show as "Sign-in unknown", never as connected. Every
app's state SHALL come from the one list query.

#### Scenario: App is signed in

- **WHEN** the app's grant has at least one unrevoked token family holding a
  usable credential — an unconsumed, unexpired refresh token, or for a
  family without refresh an unexpired access token
- **THEN** the row reads "Connected", and the pane reads "signed in" with the connected and used dates

#### Scenario: An unexpired family row whose credential lapsed

- **WHEN** a family's row is unrevoked and unexpired but its last unconsumed
  refresh token has expired
- **THEN** the row does not read "Connected"

#### Scenario: Every family ended

- **WHEN** no family under the grant of an app that Home lists holds a usable credential
- **THEN** the row reads "Signed out", and the app's sign on Overview and in the
  tabs has "signed out" under it
- **AND** the pane reads "signed out since `<date>`" or "signed out" and tells the
  owner to open the app and connect again

#### Scenario: State cannot be read

- **WHEN** the app's sign-in state is absent or unreadable
- **THEN** the row reads "Sign-in unknown", the pane reads "sign-in unknown", and neither claims that the app is connected

## ADDED Requirements

### Requirement: Home lists an app that signed out once

An app registers anew when it connects again, and Home cannot tell that from the same app on another computer: entries of one name count as one app. Home SHALL leave out a signed-out entry when a later entry of the same name exists, or one that is not signed out. It SHALL show the entry again at the next read once no such other entry is left.
An app that names itself SHALL NOT stand for one whose name Home vouches for. Every entry that is not signed out SHALL stay in the list.

#### Scenario: The same app is signed out more than once

- **WHEN** the list holds several signed-out entries of one name, all named by Home or all by themselves, and every entry of that name is signed out
- **THEN** Overview and Apps show the entry that connected last, and no other of them

#### Scenario: An app with earlier entries is disconnected

- **WHEN** the owner disconnects an app that hides signed-out entries of its name
- **THEN** Home disconnects those too, so that none of them takes its place in the list

#### Scenario: Two entries of one name are in use

- **WHEN** two entries of one name are not signed out
- **THEN** Overview and Apps show both

### Requirement: Exomem theme follows an explicit account choice

Exomem SHALL offer Auto, Light and Dark through one shared control. Auto follows the device; explicit choices remain selected across device changes.
The account SHALL store the selected mode separately from its effective colour scheme. A known account choice SHALL apply before first paint.
Browser state MUST remain scoped to the account and reset on sign-out or account switching. Theme changes MUST NOT reload the page or remount live graphs.

#### Scenario: Owner changes the theme

- **WHEN** an owner selects Light or Dark
- **THEN** every Exomem surface applies that theme immediately and remembers the account choice
- **AND** a later email sends that scheme without an alternate colour-scheme media block

#### Scenario: Owner selects Auto

- **WHEN** the device changes its colour scheme while Auto is selected
- **THEN** the page follows the device without a reload
- **AND** future email uses the last effective base scheme and supports the alternate scheme

#### Scenario: A different account signs in

- **WHEN** the browser switches to another account
- **THEN** its first paint uses that account's known preference rather than the previous account's browser cache

#### Scenario: Preference service is unavailable

- **WHEN** the optional pre-paint preference lookup exceeds its bounded deadline
- **THEN** the page uses a valid same-account snapshot or anonymous Auto fallback without blocking authentication
- **AND** a failed save never claims that the account preference was persisted

### Requirement: Home follows the current frame without fabricated map data

Home SHALL have three pages, Overview, Apps and Settings, each with an address of its own, under one frame that stays while the page changes. The frame SHALL hold the header, the way back and, on a phone, a bar at the foot with the pages.
A tile, a menu entry or a bar entry SHALL appear only when its page exists and its data is real. Home SHALL NOT substitute sample data for a part that has not shipped.

#### Scenario: Owner opens Home before the map preview ships

- **WHEN** Home renders a known account state
- **THEN** its existing controls use the current frame and actual account data
- **AND** the deferred map card creates no blank slot or dead navigation action

### Requirement: The web behind Home is decoration

Home SHALL omit the deferred map preview without reserving empty space or substituting sample graph data. The web behind the pages is decoration, the same for every owner. Home SHALL NOT present it as the owner's notes, and it SHALL carry no count and no label.

#### Scenario: Owner opens Home with an empty memory

- **WHEN** an owner whose memory holds no note opens Home
- **THEN** the web lies behind the page as for every owner, hidden from assistive technology
- **AND** no text or number on the page refers to it

### Requirement: The owner's work outlives a page of Home

When the owner changes the page, these SHALL go on with their dialogs: an upload, a pasted draft, an export, an email change, a sign-in change, a storage purchase, a level change, a deletion request, "What's new" and the pane that connects an app. Every other pane SHALL close with its page. What it had sent SHALL still count, and Home SHALL show it at the next read.
A link that names a part of the earlier one-page Home SHALL lead to the page that holds that part.

#### Scenario: Owner changes the page during an upload

- **WHEN** an upload runs and the owner goes from Overview to Settings
- **THEN** the upload continues and both pages show its measured state

#### Scenario: An app connects while its pane is open

- **WHEN** the owner opens the pane that connects an app, and an app is authorized after the pane's first read of the list
- **THEN** the pane names that app as connected, and the app stands on Overview and Apps without a reload

#### Scenario: An authorized app has no session yet

- **WHEN** the pane waits for an app, and the app is authorized but still signed out
- **THEN** the pane goes on waiting until the app has signed in or its sign-in is unknown

#### Scenario: Owner presses beside a step that holds a code

- **WHEN** a dialog shows a code or asks for it back, and the owner presses outside it or pulls it down
- **THEN** the dialog stays open, and its buttons still close it

#### Scenario: A pane closes after its opener is gone

- **WHEN** a pane closes, the control that opened it is no longer on the page, and nothing has the focus
- **THEN** the focus goes to the place that the pane's own flow names, such as the title of the row it changed, or else to the page's title

#### Scenario: Owner leaves the setup of the tenant lock

- **WHEN** the setup of the tenant lock shows a recovery code and the owner goes to another page
- **THEN** the setup ends and the tenant lock stays off
- **AND** a later setup shows a new recovery code, which the owner types back before the lock can turn on

#### Scenario: Owner follows an old link

- **WHEN** an owner opens Home with the fragment of "Your data"
- **THEN** Settings opens at "Your data"

### Requirement: Home moves only for real activity and only with Live view on

The wordmark, the drawing and the app signs SHALL show activity only when it is real and newly observed, and only while Live view is on. Live view SHALL be off until the owner turns it on, and the choice SHALL hold for that account in that browser until another account turns it on there. Two movements show no activity and need no Live view: the drawing leans to the mouse pointer, and a change of pages moves. Under reduced motion all of these SHALL remain still.

#### Scenario: Live view is off

- **WHEN** new activity arrives and the owner never turned Live view on in this browser
- **THEN** Home shows the activity as text and nothing lights up or moves for it

#### Scenario: A second account uses the same browser

- **WHEN** one account turned Live view on and another account signs in to the same browser
- **THEN** Live view is off for the second account until its owner turns it on

#### Scenario: Initial activity history loads

- **WHEN** Home receives its first historical activity response
- **THEN** it shows the reported facts without replaying an activity ripple

### Requirement: Home offers Cloud plugin downloads and manual connection

Home SHALL link to the current released Claude and OpenAI Cloud plugin ZIPs and their official installation guides. These links SHALL remain available after either provider is connected. When an OpenAI plugin listing is published, Home SHALL link directly to that listing while retaining the ZIP for workspace-managed installation. Home SHALL retain the configured MCP address and involvement instructions for manual connection. Guidance MUST qualify provider plan and workspace limits and MUST NOT imply unverified package approval or directory publication.

#### Scenario: Both providers are already connected

- **WHEN** the owner opens "Add an app" after connecting both providers
- **THEN** the pane still lists both, each marked "Connected"
- **AND** choosing one offers its Cloud plugin download and, under "Connect without the plugin", the address and the instructions

#### Scenario: The owner opens the published OpenAI plugin

- **WHEN** the owner opens "Add an app" and chooses ChatGPT
- **THEN** Home links directly to the published ChatGPT listing and keeps the ZIP upload path available
- **AND** Home does not claim that a newer ZIP has been approved for that listing

### Requirement: Export is a plain ZIP kept for a limited time

An export SHALL be a plain ZIP of Markdown files and attachments. The system SHALL keep it at the Cloud object store, with provider encryption, for `EXOMEM_EXPORT_TTL_HOURS` hours (default 24), then delete it. The privacy page SHALL describe the export in these terms.

#### Scenario: Export reaches its time limit

- **WHEN** a ready export passes its expiry
- **THEN** no object version of the archive remains and Home shows the export as expired

#### Scenario: Privacy page states the real handling

- **WHEN** an owner reads the privacy page
- **THEN** it says that an export is a plain ZIP kept at the object store with provider encryption until its expiry, and then deleted
- **AND** it does not say that the export is encrypted to a key only the owner holds

#### Scenario: Export fails

- **WHEN** the export job fails or passes its deadline
- **THEN** Home shows the failed state with its code and offers a new export

### Requirement: Owners start exports from Home

An owner SHALL start an export from Home while the tenant is not deleting and the cell is running, read-only or stopped and has run before. Home SHALL show one display state: none, packing, ready until a computed time, expired with the time it expired (none when a newer export replaced it), or failed with a code. A new export SHALL replace a ready one. The system SHALL allow three export requests in 24 hours.

#### Scenario: Owner exports a running account

- **WHEN** an owner of a running cell starts an export
- **THEN** Home shows packing, and then ready with the expiry computed in the reader's time zone

#### Scenario: Owner exports a stopped account

- **WHEN** an owner whose cell has run before and is now stopped starts an export
- **THEN** the export completes and the cell stays stopped

#### Scenario: Cell never held data

- **WHEN** an owner whose cell never ran starts an export
- **THEN** the system answers 409 `EXPORT_NO_DATA`

#### Scenario: Export is already open

- **WHEN** an owner starts an export while one is packing
- **THEN** the system answers 409 `EXPORT_IN_PROGRESS`

#### Scenario: Tenant is deleting

- **WHEN** an owner whose tenant is being deleted starts an export
- **THEN** the system answers 403 `EXPORT_UNAVAILABLE`

#### Scenario: Owner replaces a ready export

- **WHEN** an owner starts a new export while one is ready
- **THEN** Substrate marks the older export superseded in the same transaction, and Home shows it as expired at once
- **AND** the cell controller deletes its archive

#### Scenario: Owner exceeds the limit

- **WHEN** an owner starts a fourth export within 24 hours
- **THEN** the system answers 429

### Requirement: Export downloads start from Home and the ready email is sent once

The download link for an export SHALL come only from a Home request or from a request that carries the owner's Cloud OAuth bearer, such as the `exomem cloud export` command (amended 2026-10-24 by `serve-cloud-transfer-tools`). The system SHALL return the link only in the HTTP response to that request, never in an assistant tool result, an email or a log, and only while the export is ready and unexpired, checked on every read until the link is returned. Each link SHALL be an https URL, expire within five minutes, name only that export's object version, and be served as an attachment. Substrate MUST NOT send or log a link, and MUST NOT persist one anywhere but the export row. When an export becomes ready, the system SHALL send one email that links to Home.

#### Scenario: Owner downloads a ready export

- **WHEN** an owner asks for the link of a ready export
- **THEN** the system answers 200 with the link and its expiry, with `no-store` and `no-referrer` headers

#### Scenario: Owner's command line downloads a ready export

- **WHEN** a request carries the owner's access token, as `exomem cloud export` sends it, and asks for the link of a ready export
- **THEN** the system answers as it does for Home, and an assistant tool result never carries the link

#### Scenario: Link is not ready yet

- **WHEN** the cell controller has not finished the link
- **THEN** the system answers 202 `pending` and Home asks again

#### Scenario: Export fails while the request waits

- **WHEN** the export fails after the request and before the controller's link arrives
- **THEN** the system answers 409 `EXPORT_NOT_READY` and never returns the link

#### Scenario: Controller issues a link that is not https

- **WHEN** the controller's link is not an https URL
- **THEN** the system answers 502 `EXPORT_LINK_INVALID` and neither returns nor logs the link

#### Scenario: Export has expired

- **WHEN** an owner asks for the link after expiry
- **THEN** the system answers 410 `EXPORT_EXPIRED`

#### Scenario: Ready email

- **WHEN** an export becomes ready and the reconciliation runs twice
- **THEN** exactly one email is sent, and it links to Home

### Requirement: The export row says when assistants pause

When an export will stop a cell that serves assistants, which is a running or read-only cell, the export row on Home SHALL say that the assistants pause for a few minutes, before the owner starts and while the export packs. The row MUST NOT say so for a stopped cell.

#### Scenario: Running cell, no export yet

- **WHEN** the cell is running and no export exists
- **THEN** the row says that the assistants pause for a few minutes while the export packs

#### Scenario: Export packs on a cell that serves assistants

- **WHEN** the cell is running or read-only and the export is packing
- **THEN** the row says that the assistants are back in a few minutes and that an email follows when the export is ready
- **AND** its description does not repeat the pause sentence

#### Scenario: Stopped cell

- **WHEN** the cell is stopped
- **THEN** the export row does not say that assistants pause

### Requirement: A level stands with its app and names the others it reaches

Home SHALL show the level with each connected app that is not signed out, and in the steps that connect an app by its address. The steps for a plugin, and an ended Home, SHALL show no level. While the level can change, Home SHALL name the other connected apps that follow it.

#### Scenario: Two chat apps are connected

- **WHEN** the owner opens the level of one of two connected chat apps
- **THEN** Home names the other one as an app that changes too

### Requirement: Levels on Home read and write the same store the assistant uses

Home SHALL show a level, and let the owner change it, at each connected app that uses it: one for chat apps, one for coding agents. Home SHALL use the same preference as the assistant's `memory_settings` tool, for the owner audience. A write SHALL name the levels that the owner saw, and SHALL be refused with the current state when Home reads other levels before it writes. Home SHALL NOT overwrite an operator override. When the cell is unavailable, Home SHALL say so and SHALL offer no switch.

#### Scenario: Owner sets a level on Home

- **WHEN** an owner sets the level of a connected chat app to Light on Home
- **THEN** every other connected chat app shows Light on Home too
- **AND** the assistant's next settings read for the same tenant shows that level

#### Scenario: Assistant sets a level

- **WHEN** an assistant sets coding agents to Off
- **THEN** Home shows Off at each connected coding agent on its next load

#### Scenario: Levels changed since the owner saw them

- **WHEN** a write names other levels than the ones that the system reads before it writes
- **THEN** the system answers 409 `PREFERENCE_CONFLICT` with the current state

#### Scenario: Cell is read-only

- **WHEN** the cell is read-only
- **THEN** a write answers 409 `CLOUD_CELL_READ_ONLY` and the switch is disabled

#### Scenario: Operator override

- **WHEN** an operator override is set for a context
- **THEN** a write answers 409 `PREFERENCE_OPERATOR_OVERRIDE` and the level stays as it is

#### Scenario: Cell cannot answer

- **WHEN** the cell is stopped, not ready, unreachable or runs an older image
- **THEN** Home shows that the levels are unavailable with the reason and offers no switch

### Requirement: Home's app rows say when each app was last used

Under an app's sign, on Overview and in the tabs, Home SHALL give the day of its last use in the reader's time zone: "today", "yesterday" or the date. The pane behind "Connection" SHALL say when the app connected and that it was "used" on that day. Without a recorded call, both MUST say nothing about use. Within an hour of connecting, the pane SHALL read "connected just now" or "connected 12 minutes ago"; a reviewer's keeps the date. A signed-out app SHALL show that state in place of these days.

#### Scenario: App used today

- **WHEN** the gateway recorded a call from the app earlier on the reader's current day
- **THEN** "today" stands under the app's sign, and the pane reads "connected 5 October · used today"
- **AND** the row "Connection" says nothing about use

#### Scenario: App never called

- **WHEN** the gateway has recorded no call from the app
- **THEN** the pane reads "connected 5 October", and neither it nor the sign says anything about use

### Requirement: An app that names itself does not look like one that Home knows

While an app's name comes from the app itself, the row "Connection" on its panel SHALL say "name from the app · sends access to {destination}", in every state. The sign of a web app SHALL be a letter only for a platform that Home verified or a name that the operator gave. Every other web app SHALL have the neutral sign of the consent page.

#### Scenario: A stranger's app calls itself Claude

- **WHEN** an unverified web app that declares the name "Claude" is connected
- **THEN** Overview and the tabs of Apps show it with the neutral sign
- **AND** its panel says that the name is from the app and where its access goes, before any pane opens
- **AND** Home does not call Claude connected, and still offers to connect it

### Requirement: Every page of Home shows a reset of the sign-in

A waiting reset of the sign-in, or its cancellation, SHALL show on Overview, Apps and Settings, with its action. The notice about apps that a recovery disconnected SHALL show on Overview only, once no reset shows there.

#### Scenario: A reset waits while the owner is on Settings

- **WHEN** a reset waits and the owner opens Settings
- **THEN** Settings shows the notice with the control that checks a factor

### Requirement: Home shows an open request on the tenant lock

While a request to export or delete a locked memory without an unlock secret waits or can run, Overview SHALL say so with the time until which it does. That notice SHALL lead to the tenant lock in Settings, and SHALL NOT be dismissible while the request is open. The tenant lock's row in Settings SHALL say the same.

#### Scenario: A request waits

- **WHEN** a request to delete a locked memory waits and the owner opens Overview
- **THEN** the notice says until when it waits, and its link opens the pane where the owner can cancel it

### Requirement: The live activity line is content free

Home SHALL show recent assistant activity as client family, action (recalled or saved), item count and time. The client family MUST be one of the cell's closed set of families, else unknown. The activity data MUST NOT contain note titles, paths, queries or content. Home SHALL read it on load, on tab focus and every 30 seconds while the tab is visible. When the activity is unavailable, Home SHALL show nothing in its place, and MUST NOT show zero.

An activity event MAY carry `app_id`, the canonical UUID of its authenticated OAuth grant.
The gateway SHALL set that identity from the access token's stored grant and refuse caller copies.
Home SHALL join it only to the same owner's connected app ID, never to a family or display name.
Missing or invalid identity SHALL remain unknown without discarding the event.
Initial history SHALL stay quiet. While Live view is on, newly observed activity SHALL illuminate its matching app for three seconds.
Its graph event SHALL use that app's position in the displayed list as its origin.

#### Scenario: Two connections share a provider

- **WHEN** a new event identifies the second of two connected grants from the same provider while Live view is on
- **THEN** only that grant's app sign receives the amber border and glyph for three seconds
- **AND** the graph starts the event from that app's position

#### Scenario: An event has no matching actor

- **WHEN** an event has no valid app ID or its grant is absent or disconnected
- **THEN** Home retains its content-free activity facts without illuminating a guessed app

#### Scenario: Home first reads historical activity

- **WHEN** Home loads a feed that already contains events
- **THEN** it displays their facts without replaying their animation or row feedback

#### Scenario: Assistant recalls notes

- **WHEN** an assistant recalls five notes
- **THEN** Home shows the client, "recalled", the count 5 and a time that updates in the browser

#### Scenario: Home loses the connection after a save

- **WHEN** the memory is on, the newest known activity is a save, and Home can no longer reach its own server
- **THEN** Home still gives the time of that save beside the time of its last answer

#### Scenario: Client is not a known family

- **WHEN** the cell names a client outside its set of client families
- **THEN** Home receives the event with an unknown client and never the cell's text

#### Scenario: Same client repeats an action

- **WHEN** one client takes the same action twice within 60 seconds
- **THEN** the two events appear as one

#### Scenario: Cell restarted

- **WHEN** the cell pod restarts
- **THEN** the event list is empty and its start time moves forward to the restart

#### Scenario: New account has no notes

- **WHEN** the note count is zero
- **THEN** Home says it waits for the first note

#### Scenario: Activity is unavailable

- **WHEN** the cell is stopped, not ready, unreachable or runs an older image
- **THEN** Home shows no activity line and no count

### Requirement: Home storage shows the real disk

Home SHALL show storage used and the filesystem size from the latest stored observation, with the observation time. It MUST NOT use a fixed plan allowance. When no observation exists, Home SHALL show storage as unknown with no bar.

#### Scenario: Observation exists

- **WHEN** the latest backup reported 1.2 GB used of a 10 GB filesystem
- **THEN** the bar shows 1.2 of 10 GB and the observation time

#### Scenario: Cell was never measured

- **WHEN** no report exists
- **THEN** Home shows storage as unknown and draws no bar

### Requirement: Home shows plan and dates from stored data

Home SHALL show the plan name, the next payment date, the next payment amount, the end date of a cancelled plan that still runs, the read-only end date, the kept-until date, a reviewer's access end date and whether the friend price applies. Each fact MUST come from stored data, except the next payment amount, which the system SHALL read from Paddle's preview of the subscription's next transaction and SHALL cache for at most 10 minutes per subscription. Each date SHALL render in the reader's time zone. A fact that the system cannot know MUST show as unknown with a reason, never as zero or an invented value.

#### Scenario: Paying owner

- **WHEN** a subscribed owner opens Home
- **THEN** the plan name is the stored Paddle price name and the next payment date is the stored next billing date

#### Scenario: Complimentary owner

- **WHEN** an owner has complimentary access
- **THEN** the next payment is unknown with the reason `complimentary`

#### Scenario: Cancelled plan still runs

- **WHEN** a cancellation is scheduled for the end of the paid period
- **THEN** Home shows the day the plan ends, and the next payment is unknown with the reason `ending`

#### Scenario: Next payment amount

- **WHEN** a subscribed owner opens Home
- **THEN** the next payment amount is the grand total of Paddle's next transaction for that subscription, so a friend price or an older price shows its own amount
- **AND** the amount is unknown with the reason `unavailable` when Paddle does not answer, and never a preview of the base price

#### Scenario: Payment failed

- **WHEN** an owner's payment failed and the dunning window is configured
- **THEN** read-only access ends on the grace start plus the configured dunning days

#### Scenario: Grace start is unknown

- **WHEN** an owner is past due and the grace start is unknown
- **THEN** the read-only end date is unknown with the reason `grace_start_unknown`

#### Scenario: Dunning window is not configured

- **WHEN** no dunning window is configured
- **THEN** the read-only end date is unknown with the reason `dunning_window_unconfigured`

#### Scenario: Friend price applies

- **WHEN** the provider-reported price equals the configured friend price or its discount equals the configured legacy friend discount
- **THEN** Home shows the friend price as applied, with the inviter's name

#### Scenario: Reviewer opens Home

- **WHEN** a reviewer opens Home
- **THEN** it shows the credential's end date and no billing

### Requirement: Every account has a support reference

The system SHALL give each tenant a unique support reference of 4 to 8 Crockford base-32 characters. Home SHALL show it as `EX-` followed by the reference. The reference MUST be stored on the tenant and MUST NOT change.

#### Scenario: New tenant

- **WHEN** a tenant is created
- **THEN** it receives a unique support reference without a person choosing it

#### Scenario: Trouble state

- **WHEN** Home shows a service problem
- **THEN** it shows the support reference with a way to copy it

### Requirement: The web journey learns a connection by polling

The setup step SHALL poll the connected-app list every 3 seconds for the first 10 minutes. It SHALL move to "joined" when an app has a last-authorized time later than the server time of the first poll, and SHALL name that app. After 10 minutes it SHALL keep waiting and poll every 30 seconds. The first-party Home client MUST NOT trigger it.

#### Scenario: App connects while the page waits

- **WHEN** an app connects after the first poll
- **THEN** the page moves to "joined" and names the app

#### Scenario: App was connected before the page opened

- **WHEN** an app's last-authorized time is earlier than the first poll's server time
- **THEN** the page keeps waiting

#### Scenario: Nothing connects for 10 minutes

- **WHEN** 10 minutes pass with no new connection
- **THEN** the page keeps waiting with no new element and polls every 30 seconds
