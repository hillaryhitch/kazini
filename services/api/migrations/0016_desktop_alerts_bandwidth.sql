-- 0016: Desktop Link alerts (per-user notification preferences, web-push subscriptions), daily transfer usage for bandwidth quotas,
-- and a lookup used by the scheduler to find runs waiting on a person's answer.

CREATE TABLE notification_prefs (
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event text NOT NULL CHECK (event IN ('prompt','proposal','run_finished','run_failed','run_needs_input','reconnect','device')),
  in_app boolean NOT NULL DEFAULT true,
  email boolean NOT NULL DEFAULT false,
  push boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, event)
);
CREATE TRIGGER notification_prefs_updated_at BEFORE UPDATE ON notification_prefs FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_prefs FORCE ROW LEVEL SECURITY;
CREATE POLICY notification_prefs_tenant ON notification_prefs USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_prefs TO kazini_app;

CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint text NOT NULL,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text NOT NULL DEFAULT '',
  failures integer NOT NULL DEFAULT 0,
  last_ok_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id, endpoint)
);
CREATE TRIGGER push_subscriptions_updated_at BEFORE UPDATE ON push_subscriptions FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY push_subscriptions_tenant ON push_subscriptions USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO kazini_app;

CREATE TABLE device_usage_daily (
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  day date NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  up_bytes bigint NOT NULL DEFAULT 0,
  down_bytes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, day)
);
CREATE INDEX device_usage_org_day_idx ON device_usage_daily (org_id, day);
ALTER TABLE device_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_usage_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY device_usage_daily_tenant ON device_usage_daily USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON device_usage_daily TO kazini_app;

-- Orgs that have a run waiting on a desktop question, so the scheduler can time them out without scanning every tenant.
CREATE FUNCTION kz_desktop_wait_orgs()
RETURNS TABLE (org_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT DISTINCT a.org_id FROM approvals a WHERE a.status = 'pending' AND a.action->>'connector' = 'desktop'
$$;
REVOKE ALL ON FUNCTION kz_desktop_wait_orgs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_desktop_wait_orgs() TO kazini_app;
