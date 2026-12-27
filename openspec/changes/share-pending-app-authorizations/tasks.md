## 1. Pending authorizations

- [x] 1.1 Add the network digest to a pending row, and in a migration of its own the index on the grant of an authorization code
- [x] 1.2 Take the oldest place of the busiest network when every place is taken
- [x] 1.3 Test a full table with a newcomer, with the busiest network itself, with locked rows, with one place for each network and with rows without a digest
- [x] 1.4 Say on the page that the request has ended, and emit the reason of a refusal

## 2. Access-log codes

- [x] 2.1 End the earlier codes in the transaction that makes a new one, and say so on the page
- [x] 2.2 Test a second code, the session of the first one, two codes at once, and another owner's code
