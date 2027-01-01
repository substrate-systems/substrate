# exomem-home Specification

## Purpose

Define the private hosted workspace, non-technical onboarding journey, memory interactions, and safe account controls for Exomem owners.

## Requirements

### Requirement: Exomem Home reflects service state honestly

The signed-in Home surface SHALL render one of preparing, awaiting-payment, ready, degraded, suspended, deletion-pending, or deleted states from authoritative control-plane data. It MUST NOT display the ready view before the tenant's cell passes readiness.

#### Scenario: Tenant is provisioning

- **WHEN** the owner's cell is not yet ready
- **THEN** Home shows plain-language deterministic progress, polls a content-free status route, and exposes the support reference

#### Scenario: Tenant is ready

- **WHEN** the entitlement and the cell's readiness both permit service
- **THEN** Home presents connecting an assistant as the primary action, with the tenant's Cloud connector address

#### Scenario: Tenant is suspended

- **WHEN** manual or entitlement suspension is active
- **THEN** Home explains the available recovery and account actions, and never attempts to route around suspension

### Requirement: Portability and account controls are understandable and safe

Home SHALL provide service status, billing source/status, sign-out, and product-scoped deletion. A tenant SHALL get a portable export by asking support. Home SHALL NOT offer a control whose route cannot reach the tenant's cell. Destructive deletion MUST use a fresh single-use confirmation and distinguish queued work from completed destruction.

#### Scenario: Home offers no control that cannot reach the tenant's cell

- **WHEN** a ready Cloud tenant opens Home and uses every control on it
- **THEN** no request goes to a route that reaches only Hosted cells

#### Scenario: Owner requests export

- **WHEN** an owner wants a portable export
- **THEN** they ask support, as the privacy page says, and receive an export encrypted to a key only they hold

#### Scenario: Owner starts deletion

- **WHEN** an owner initiates deletion
- **THEN** Home explains that Exomem data will be removed while unrelated products remain, sends a fresh confirmation, and does not delete on the first click

#### Scenario: Deletion is still destroying storage

- **WHEN** the cell is sealed but external destruction is pending
- **THEN** Home says deletion is in progress and offers no capture/recall surface

### Requirement: Authenticated Home content is private by default

Home, invite redemption, and account pages SHALL be `noindex`, SHALL NOT put vault content or queries into analytics, and SHALL prevent sensitive content from entering server logs, client error reporting, cache keys shared across users, or static rendering artifacts.

#### Scenario: Sensitive content causes a client or server error

- **WHEN** a capture, recall, path, file, or cell response contains a seeded sensitive sentinel
- **THEN** the sentinel is absent from analytics events, operational logs, shared caches, rendered error diagnostics, and request URLs

### Requirement: Home is accessible and resilient for non-technical users

The primary onboarding, connect, status, billing, and deletion flows SHALL support keyboard operation, programmatic labels, visible focus, meaningful loading states, reduced motion, and narrow mobile layouts. Recoverable errors MUST offer one concrete next action.

#### Scenario: User navigates with a keyboard on a narrow screen

- **WHEN** Home is used without a pointer at a mobile viewport
- **THEN** the connect, status, and account controls remain reachable in a logical order without horizontal scrolling

#### Scenario: Recoverable service error occurs

- **WHEN** an action fails with a retryable gateway or lifecycle code
- **THEN** Home explains the next action and displays a copyable support reference

### Requirement: Home names a signed-in app that has gone quiet

While the cell serves app calls, a signed-in app row SHALL read "not used since `<date>`" and "reconnect it in the app if that’s unexpected" once its last recorded use is 72 hours old, computed at render time. A row without a readable last use SHALL NOT make this claim, and the line SHALL NOT sign the app out, send an email or add a query.

#### Scenario: Signed-in app unused for three days

- **WHEN** a signed-in app's last recorded use is 72 hours or more ago
- **THEN** the row reads "not used since `<date>`" and "reconnect it in the app if that’s unexpected" instead of "used `<date>`"

#### Scenario: Weekend gap

- **WHEN** a signed-in app's last recorded use is three calendar days ago but less than 72 hours ago
- **THEN** the row reads "used `<date>`"

#### Scenario: No recorded use

- **WHEN** a signed-in app has no recorded last use
- **THEN** the row says nothing about use and makes no quiet claim

#### Scenario: Cell serves no calls

- **WHEN** the cell is paused, suspended or otherwise not serving app calls
- **THEN** the row reads "used `<date>`" and makes no quiet claim, since the gateway records no use while it refuses calls

#### Scenario: Not signed in

- **WHEN** the app's row reads signed out or sign-in unknown
- **THEN** the row keeps that state's copy, whatever the last use

### Requirement: Home's app rows say whether each app can still reach the Exomem

Each connected app row SHALL say whether the app can still reach the Exomem,
computed at render time from the database: signed in while a token family
under the grant holds a usable credential, else signed out with the day the
last live family ended and the remedy "Open `<app>` and connect Exomem
again". A row whose state cannot be read SHALL show unknown, never signed
in. Every row's state SHALL come from the one list query.

#### Scenario: App is signed in

- **WHEN** the app's grant has at least one unrevoked token family holding a
  usable credential — an unconsumed, unexpired refresh token, or for a
  family without refresh an unexpired access token
- **THEN** the row reads "signed in" with its connected and used dates

#### Scenario: An unexpired family row whose credential lapsed

- **WHEN** a family's row is unrevoked and unexpired but its last unconsumed
  refresh token has expired
- **THEN** the row does not read signed in

#### Scenario: Every family ended

- **WHEN** no family under the app's grant holds a usable credential
- **THEN** the row reads "signed out since `<date>`" or "signed out" and tells
  the owner to open the app and connect Exomem again

#### Scenario: State cannot be read

- **WHEN** the row's sign-in state is absent or unreadable
- **THEN** the row shows unknown and never claims the app is signed in

### Requirement: Owners can save pasted text from Home

Home SHALL offer a text field beside its file picker. An explicit save SHALL send one non-empty paste of at most 16 KiB UTF-8 to the signed-in owner's writable cell. The route SHALL verify the browser session and CSRF proof, and SHALL derive the tenant, tool, and destination on the server.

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

### Requirement: Home refuses pastes it cannot store safely

Home and the route SHALL refuse, before any cell call, text that contains an `http` or `https` address in literal, entity-encoded or Markdown link form, a `www.` autolink, a protocol-relative link target, or raw HTML, while the writer cannot safely store web addresses. They SHALL refuse text whose Markdown check does not finish within its time budget, and SHALL send no text they could not check.

#### Scenario: A paste holds a web address

- **WHEN** the owner saves text that contains a link to an `https` address
- **THEN** no cell call is made and Home asks the owner to remove web addresses and HTML

#### Scenario: A paste is too complex to check

- **WHEN** the owner saves text whose Markdown check runs past its time budget or fails
- **THEN** no cell call is made and Home suggests adding the text as a file
