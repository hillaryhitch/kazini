-- 0014: Desktop Link (docs/DESKTOP-LINK.md): devices, pairing, folder grants, sessions, prompts, synced files, jobs, write-back proposals, notifications.

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hire_id uuid REFERENCES hires(id) ON DELETE SET NULL,
  name text NOT NULL DEFAULT '',
  os text NOT NULL DEFAULT '',
  app_version text NOT NULL DEFAULT '',
  tier smallint NOT NULL DEFAULT 1 CHECK (tier IN (0,1)),
  public_key text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  files_sync boolean NOT NULL DEFAULT false,
  machine_control boolean NOT NULL DEFAULT false,
  screen_control boolean NOT NULL DEFAULT false,
  perms_expires_at timestamptz,
  grant_version integer NOT NULL DEFAULT 1,
  killed boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  last_ip text,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_owner_idx ON devices (org_id, owner_id, created_at DESC);
CREATE TRIGGER devices_updated_at BEFORE UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE devices FORCE ROW LEVEL SECURITY;
CREATE POLICY devices_tenant ON devices USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE ON devices TO kazini_app;

CREATE TABLE device_pairings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hire_id uuid NOT NULL REFERENCES hires(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','redeemed','expired','cancelled')),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  device_id uuid REFERENCES devices(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER device_pairings_updated_at BEFORE UPDATE ON device_pairings FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE device_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_pairings FORCE ROW LEVEL SECURITY;
CREATE POLICY device_pairings_tenant ON device_pairings USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON device_pairings TO kazini_app;

CREATE TABLE device_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  path text NOT NULL,
  can_read boolean NOT NULL DEFAULT true,
  can_write boolean NOT NULL DEFAULT false,
  can_delete boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_grants_device_idx ON device_grants (org_id, device_id);
CREATE TRIGGER device_grants_updated_at BEFORE UPDATE ON device_grants FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE device_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY device_grants_tenant ON device_grants USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON device_grants TO kazini_app;

CREATE TABLE device_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  ip text,
  app_version text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_sessions_device_idx ON device_sessions (org_id, device_id, connected_at DESC);
CREATE TRIGGER device_sessions_updated_at BEFORE UPDATE ON device_sessions FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE device_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY device_sessions_tenant ON device_sessions USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE ON device_sessions TO kazini_app;

CREATE TABLE device_prompts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
  hire_id uuid REFERENCES hires(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('folder_access','delete','overwrite','command','screen','keyboard','egress')),
  detail jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  scope text CHECK (scope IN ('once','task','always')),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_via text CHECK (decided_via IN ('web','device')),
  decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_prompts_idx ON device_prompts (org_id, device_id, status, created_at DESC);
CREATE TRIGGER device_prompts_updated_at BEFORE UPDATE ON device_prompts FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE device_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_prompts FORCE ROW LEVEL SECURITY;
CREATE POLICY device_prompts_tenant ON device_prompts USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON device_prompts TO kazini_app;

CREATE TABLE sync_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  hire_id uuid REFERENCES hires(id) ON DELETE SET NULL,
  path text NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  sealed jsonb NOT NULL,
  working_sha256 text,
  screened jsonb NOT NULL DEFAULT '[]',
  expires_at timestamptz NOT NULL,
  UNIQUE (device_id, path),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_files_expiry_idx ON sync_files (expires_at);
CREATE TRIGGER sync_files_updated_at BEFORE UPDATE ON sync_files FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE sync_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_files FORCE ROW LEVEL SECURITY;
CREATE POLICY sync_files_tenant ON sync_files USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON sync_files TO kazini_app;

CREATE TABLE sync_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('upload','download','writeback')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','blocked')),
  path text NOT NULL DEFAULT '',
  bytes bigint NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_jobs_device_idx ON sync_jobs (org_id, device_id, created_at DESC);
CREATE TRIGGER sync_jobs_updated_at BEFORE UPDATE ON sync_jobs FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE sync_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY sync_jobs_tenant ON sync_jobs USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON sync_jobs TO kazini_app;

CREATE TABLE write_back_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  hire_id uuid REFERENCES hires(id) ON DELETE SET NULL,
  run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
  path text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('new','change')),
  base_sha256 text,
  new_sha256 text NOT NULL,
  sealed jsonb NOT NULL,
  diff text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','applied','conflict','kept_both','failed','expired')),
  result jsonb NOT NULL DEFAULT '{}',
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  applied_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wbp_device_idx ON write_back_proposals (org_id, device_id, status, created_at DESC);
CREATE TRIGGER write_back_proposals_updated_at BEFORE UPDATE ON write_back_proposals FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE write_back_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE write_back_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY write_back_proposals_tenant ON write_back_proposals USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON write_back_proposals TO kazini_app;

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (org_id, user_id, created_at DESC);
CREATE TRIGGER notifications_updated_at BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY notifications_tenant ON notifications USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO kazini_app;

-- Pairing and device authentication happen before a tenant is known: resolve by hash without RLS, minimum columns only.
CREATE FUNCTION kz_pairing_lookup(p_hash text)
RETURNS TABLE (id uuid, org_id uuid, user_id uuid, hire_id uuid, status text, expires_at timestamptz, attempts integer)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT p.id, p.org_id, p.user_id, p.hire_id, p.status, p.expires_at, p.attempts FROM device_pairings p WHERE p.code_hash = p_hash LIMIT 1
$$;
REVOKE ALL ON FUNCTION kz_pairing_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_pairing_lookup(text) TO kazini_app;

CREATE FUNCTION kz_device_lookup(p_hash text)
RETURNS TABLE (id uuid, org_id uuid, owner_id uuid, public_key text, status text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT d.id, d.org_id, d.owner_id, d.public_key, d.status FROM devices d WHERE d.token_hash = p_hash LIMIT 1
$$;
REVOKE ALL ON FUNCTION kz_device_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_device_lookup(text) TO kazini_app;

-- Retention: synced server copies and stale proposals/prompts are deleted when they expire (all tenants, counts only).
CREATE FUNCTION kz_device_housekeeping()
RETURNS TABLE (files_purged bigint, proposals_expired bigint, prompts_expired bigint, pairings_expired bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f bigint; p bigint; q bigint; a bigint;
BEGIN
  DELETE FROM sync_files WHERE expires_at <= now();
  GET DIAGNOSTICS f = ROW_COUNT;
  UPDATE write_back_proposals SET status = 'expired' WHERE status IN ('pending','approved') AND expires_at <= now();
  GET DIAGNOSTICS p = ROW_COUNT;
  UPDATE device_prompts SET status = 'expired' WHERE status = 'pending' AND expires_at <= now();
  GET DIAGNOSTICS q = ROW_COUNT;
  UPDATE device_pairings SET status = 'expired' WHERE status = 'pending' AND expires_at <= now();
  GET DIAGNOSTICS a = ROW_COUNT;
  RETURN QUERY SELECT f, p, q, a;
END
$$;
REVOKE ALL ON FUNCTION kz_device_housekeeping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_device_housekeeping() TO kazini_app;
