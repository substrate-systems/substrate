-- Deleting a grant deletes its codes, which without this index reads the whole table of codes.
--
-- A file of its own: the exchange of a code locks codes and then transactions, and consent locks
-- them the other way round, so a migration that holds both can deadlock with one of them. Codes
-- cannot be written while the index builds. The table holds short-lived rows only.
SET LOCAL lock_timeout = '5s';

CREATE INDEX exomem_oauth_codes_grant_idx ON exomem_oauth_authorization_codes (grant_id);
