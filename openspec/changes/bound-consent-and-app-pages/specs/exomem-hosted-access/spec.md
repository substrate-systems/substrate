## ADDED Requirements

### Requirement: The owner's browser session issues an access-log code

The service SHALL issue an access-log code only to the owner's signed-in browser session. A request that carries an app's token SHALL be refused with an error that names the access log page, and SHALL write no code.

#### Scenario: The owner makes a code

- **WHEN** the owner asks for a code on the access log page while signed in
- **THEN** the service returns a code that opens the log until it expires

#### Scenario: A connected app asks for a code

- **WHEN** a request to issue a code carries a connected app's token
- **THEN** the service answers 403 `ACCESS_LOG_BROWSER_REQUIRED` and writes no code

### Requirement: An app page shows only as a page of its own

Every app page SHALL tell the browser not to show it inside another page, through `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`. This SHALL hold for the page and every page below it, under `/exomem/` and at the product site's root. The public product pages SHALL NOT send these headers.

#### Scenario: A browser opens the consent page

- **WHEN** a browser asks for the consent page, sign-in, Home or another app page, in either form
- **THEN** the response carries both headers

#### Scenario: A browser opens a public page

- **WHEN** a browser asks for the product's landing page or its documentation
- **THEN** the response carries neither header
