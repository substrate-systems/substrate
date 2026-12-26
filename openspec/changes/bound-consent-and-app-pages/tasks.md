## 1. Authorization requests by network

- [x] 1.1 Take a /48 limit for an IPv6 caller at the authorize route, after its /64 limit and before the pending row
- [x] 1.2 Test with real requests that one /48 stops at its limit while another /48 and an IPv4 address go on

## 2. Access-log codes

- [x] 2.1 Refuse an app's token for the `issue` action with an error that names the page, and write no code
- [x] 2.2 Test that the owner's browser session still gets a code

## 3. Pages of their own

- [x] 3.1 Send `frame-ancestors 'none'` and `X-Frame-Options: DENY` with every page
- [x] 3.2 Test every app page in both its forms, a page below it, the public pages and an encoded address
- [ ] 3.3 Read the headers from a running server
