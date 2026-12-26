## 1. Authorization requests by network

- [x] 1.1 Take a /48 limit for an IPv6 caller at the authorize route, after its /64 limit and before the pending row
- [x] 1.2 Test with real requests that one /48 stops at its limit while another /48 and an IPv4 address go on

## 2. Access-log codes

- [x] 2.1 Refuse an app's token for the `issue` action with an error that names the page, and write no code
- [x] 2.2 Test that the owner's browser session still gets a code
