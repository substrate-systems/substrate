## ADDED Requirements

### Requirement: Pending authorizations share their places fairly

The service SHALL bound the number of pending authorizations. When every place is taken, a new start SHALL take the oldest place of the network that holds the most places, where an IPv6 address counts by its /48 and any other address by itself. When another request has that place locked, the start SHALL take the next place in that order, over all networks. It SHALL refuse the start only when no place can be taken.

#### Scenario: Another network uses many places

- **WHEN** every place is taken and one network holds more places than any other
- **THEN** a start from a network with no place succeeds
- **AND** only that busiest network loses a place, its oldest

#### Scenario: The busiest network starts another authorization

- **WHEN** every place is taken and the caller's own network holds the most places
- **THEN** the start succeeds and takes the oldest place of the caller's own network

#### Scenario: The oldest place is in use

- **WHEN** another request holds the oldest place of the busiest network
- **THEN** the next oldest place of that network goes instead

#### Scenario: Every network holds one place

- **WHEN** every place is taken, each by another network, and other requests hold the oldest ones
- **THEN** a new start succeeds and takes the oldest place that no request holds

#### Scenario: A displaced person returns to the consent page

- **WHEN** a person opens the consent page of an authorization that lost its place
- **THEN** the page says that the request has ended and how to start again

### Requirement: A pending authorization names its network by a digest

A pending authorization SHALL name its network only by a keyed digest. The digest SHALL be cleared when the request is used, and SHALL otherwise be deleted with it.

#### Scenario: A pending authorization ends

- **WHEN** a pending authorization is consumed, expires and is pruned, or loses its place
- **THEN** no stored row holds an address, and the digest is gone with the row
