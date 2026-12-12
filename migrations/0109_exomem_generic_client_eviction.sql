-- Reclaiming the slots of generic clients that no one ever connected.
--
-- The generic client partition counts every dynamically registered client and every CIMD client
-- that only the generic lane admitted. A flood of registrations can fill it with clients that no
-- grant ever named. The OAuth sweep (pruneExpiredOAuthState) keeps a headroom of free slots in
-- that partition by retiring the oldest such clients, so a flood replaces only rows that carried
-- no one's access and a person registering an app finds a free slot.
--
-- first_granted_at records when a grant first named the client, set by the trigger below. It lets
-- one partial index list the unused clients of the partition in age order, so choosing the oldest
-- reads the first index entries. Without it the choice has to walk past every client that did get
-- a grant. The sweep still checks the grants table and the live-authority view itself, so a
-- client that this column wrongly lists as unused is skipped, never retired.
--
-- A client whose grants were all deleted stays marked. That only keeps it out of this retirement;
-- the idle-client sweep retires it as before.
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
  UPDATE exomem_oauth_clients
  SET first_granted_at = now()
  WHERE id = NEW.client_id AND first_granted_at IS NULL;
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_oauth_grants_mark_client
  AFTER INSERT ON exomem_oauth_grants
  FOR EACH ROW EXECUTE FUNCTION exomem_oauth_grant_marks_client();

-- The partition is the one that exomem_oauth_client_partition_of defines (0093), so a CIMD client
-- that the generic lane admitted is listed with the dynamically registered ones.
CREATE INDEX exomem_oauth_clients_unused_generic_idx
  ON exomem_oauth_clients (created_at)
  WHERE retired_at IS NULL
    AND first_granted_at IS NULL
    AND exomem_oauth_client_partition_of(admission_mode, auto_registered, client_platform) = 'generic';
