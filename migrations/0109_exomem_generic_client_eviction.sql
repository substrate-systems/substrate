-- Eviction at a full generic client partition.
--
-- A registration into a full generic partition retires the oldest generic client that no grant
-- ever named and that holds nothing live, and takes its slot. A flood then replaces only rows that
-- never carried a person's access, and a person registering an app is never refused for the fill.
--
-- first_granted_at records when a grant first named the client, set by the trigger below. It lets
-- one partial index list the unused clients in age order, so choosing the oldest unused client
-- reads the first index entry. Without it the choice has to walk past every client that did get a
-- grant, once per registration, while holding the lock that the sweep also takes. The eviction
-- still checks the grants table itself, so a client that this column wrongly lists as unused is
-- skipped, never retired.
--
-- A client whose grants were all deleted stays marked. That only keeps it out of eviction; the
-- sweep retires it as before.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_oauth_clients
  ADD COLUMN first_granted_at timestamptz;

UPDATE exomem_oauth_clients AS client
SET first_granted_at = granted.first_granted_at
FROM (
  SELECT client_id, min(created_at) AS first_granted_at
  FROM exomem_oauth_grants
  GROUP BY client_id
) AS granted
WHERE client.id = granted.client_id;

CREATE FUNCTION exomem_oauth_grant_marks_client() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- The row lock that this takes on a client that no grant has named yet is what an eviction's
  -- SKIP LOCKED sees, so a client that is being granted is never retired under it.
  UPDATE exomem_oauth_clients
  SET first_granted_at = now()
  WHERE id = NEW.client_id AND first_granted_at IS NULL;
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_oauth_grants_mark_client
  AFTER INSERT ON exomem_oauth_grants
  FOR EACH ROW EXECUTE FUNCTION exomem_oauth_grant_marks_client();

CREATE INDEX exomem_oauth_clients_unused_generic_idx
  ON exomem_oauth_clients (created_at)
  WHERE admission_mode = 'generic' AND retired_at IS NULL AND first_granted_at IS NULL;
