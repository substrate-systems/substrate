-- Raise the generic client partition bound from 50,000 to 500,000.
--
-- The bound was sized at fifty clients for each of 1,000 accounts. The load target is 10,000
-- tenants (openspec/project.md), and the same fifty clients each makes 500,000. At the old value
-- an average of five installed apps per tenant filled the partition, and from then on no one could
-- connect a new app. Since 0093 the check reads one row, so a large bound costs nothing per
-- registration. A flood from many addresses is limited by the per-address registration limit and
-- by the sweep that retires idle generic clients; the bound is the backstop behind both.
--
-- An operator who set the bound higher keeps it. The auto-registered partition is unchanged: it
-- holds one client per ChatGPT connector, which the load target does not outgrow.
SET LOCAL lock_timeout = '5s';

UPDATE exomem_oauth_client_partition_bounds
SET bound = 500000, updated_at = now()
WHERE client_partition = 'generic' AND bound < 500000;
