## ADDED Requirements

### Requirement: Authorization requests are limited by network

The authorize route SHALL limit requests by the calling address, and SHALL key an IPv6 address by its /64. It SHALL also limit an IPv6 caller by its /48. It SHALL take both limits before it writes a pending authorization. The /48 limit SHALL keep the unexpired pending authorizations of one /48 to at most half of the number the service holds for all networks. An IPv4 caller SHALL meet only its address limit.

#### Scenario: One IPv6 network reaches its limit

- **WHEN** requests from many /64 networks inside one /48 pass the /48 limit
- **THEN** the route answers further requests from that /48 with 429 and a retry time, and writes no pending authorization for them
- **AND** a request from another /48 or from an IPv4 address still starts an authorization
