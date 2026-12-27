## ADDED Requirements

### Requirement: Authorization requests are limited by network

The authorize route SHALL allow at most 60 starts per IPv4 address or IPv6 /64 in each fixed 10-minute window. For IPv6, the route SHALL then allow at most 500 starts per /48 in its own fixed 10-minute window. An IPv4 caller SHALL meet only its address limit. The route SHALL count retries and check each applicable limit before it writes a pending authorization.

#### Scenario: An office reaches its address limit

- **WHEN** an office behind one IPv4 address or IPv6 /64 makes 60 starts in a window, including retries
- **THEN** the route refuses further starts from that address or /64 until the window ends
- **AND** anyone the route refused can try again in the next window

#### Scenario: Networks share the limit for one IPv6 /48

- **WHEN** requests from several /64 networks in one /48 reach 500 starts in a window
- **THEN** until the window ends, the route answers further requests from that /48 with 429 and a retry time, and writes no pending authorization
- **AND** a request from another /48 or from an IPv4 address still starts an authorization
