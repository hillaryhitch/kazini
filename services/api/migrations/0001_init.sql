-- Kazini api — initial schema (ARCHITECTURE.md §5)
-- Applied by src/db/migrate.ts using the OWNER connection (DATABASE_URL).
-- The application connects as the non-superuser role `kazini_app`, which is subject to RLS.

-- ---------------------------------------------------------------------------
-- App role (cluster-wide; idempotent). Password is set by the migrate script from
-- KZ_APP_DB_PASSWORD when provided (required in production; trust auth in local dev).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kazini_app') THEN
    CREATE ROLE kazini_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
ALTER ROLE kazini_app NOSUPERUSER NOBYPASSRLS;

CREATE OR REPLACE FUNCTION kz_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- Current tenant from the transaction-local GUC set by withOrg(). NULL when unset.
CREATE OR REPLACE FUNCTION kz_current_org() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------------------
-- Global (non-tenant) tables
-- ---------------------------------------------------------------------------
CREATE TABLE orgs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  kind        text NOT NULL CHECK (kind IN ('internal','external')),
  markup_pct  numeric(6,2) NOT NULL DEFAULT 0 CHECK (markup_pct >= 0 AND markup_pct <= 500),
  currency    text NOT NULL DEFAULT 'KES',
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text NOT NULL,
  name            text NOT NULL DEFAULT '',
  password_hash   text,
  platform_admin  boolean NOT NULL DEFAULT false,
  mfa_secret      text,
  disabled        boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));

CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  org_id        uuid REFERENCES orgs(id) ON DELETE SET NULL,
  csrf_hash     text NOT NULL,
  expires_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  ip            text,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- ---------------------------------------------------------------------------
-- Tenant tables
-- ---------------------------------------------------------------------------
CREATE TABLE memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner','admin','manager','member','viewer')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);

CREATE TABLE invitations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email        text NOT NULL,
  role         text NOT NULL CHECK (role IN ('owner','admin','manager','member','viewer')),
  token_hash   text NOT NULL UNIQUE,
  invited_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_org_idx ON invitations (org_id);
CREATE INDEX invitations_email_idx ON invitations (lower(email));

CREATE TABLE agent_templates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid REFERENCES orgs(id) ON DELETE CASCADE, -- NULL = global catalog
  slug             text NOT NULL,
  name             text NOT NULL,
  title            text NOT NULL,
  avatar           text,
  summary          text NOT NULL DEFAULT '',
  skills           text[] NOT NULL DEFAULT '{}',
  system_prompt    text NOT NULL,
  default_tools    jsonb NOT NULL DEFAULT '[]'::jsonb,
  hourly_rate_kes  numeric(12,2) NOT NULL CHECK (hourly_rate_kes >= 0),
  model            text NOT NULL,
  category         text NOT NULL,
  eval_score       numeric(5,2),
  eval_report      jsonb,
  version          integer NOT NULL DEFAULT 1,
  published        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX agent_templates_global_slug_uq ON agent_templates (slug) WHERE org_id IS NULL;
CREATE UNIQUE INDEX agent_templates_org_slug_uq ON agent_templates (org_id, slug) WHERE org_id IS NOT NULL;

CREATE TABLE division_templates (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid REFERENCES orgs(id) ON DELETE CASCADE,
  slug                text NOT NULL,
  name                text NOT NULL,
  summary             text NOT NULL DEFAULT '',
  structure           jsonb NOT NULL,
  default_budget_kes  numeric(14,2) NOT NULL DEFAULT 0,
  showcase            boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX division_templates_global_slug_uq ON division_templates (slug) WHERE org_id IS NULL;
CREATE UNIQUE INDEX division_templates_org_slug_uq ON division_templates (org_id, slug) WHERE org_id IS NOT NULL;

CREATE TABLE divisions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  template_id     uuid REFERENCES division_templates(id) ON DELETE SET NULL,
  name            text NOT NULL,
  goal            text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','completed','disbanded')),
  budget_cap_kes  numeric(14,2) NOT NULL CHECK (budget_cap_kes >= 0),
  spent_kes       numeric(14,2) NOT NULL DEFAULT 0,
  structure       jsonb NOT NULL,
  lead_hire_id    uuid,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX divisions_org_idx ON divisions (org_id, created_at DESC);

CREATE TABLE hires (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  template_id      uuid NOT NULL REFERENCES agent_templates(id),
  division_id      uuid REFERENCES divisions(id) ON DELETE SET NULL,
  hired_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  display_name     text NOT NULL,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','released')),
  hourly_rate_kes  numeric(12,2) NOT NULL CHECK (hourly_rate_kes >= 0), -- price locked at hire time
  budget_cap_kes   numeric(14,2) NOT NULL CHECK (budget_cap_kes >= 0),
  spent_kes        numeric(14,2) NOT NULL DEFAULT 0,
  active_seconds   numeric(14,2) NOT NULL DEFAULT 0,
  tool_grants      jsonb NOT NULL DEFAULT '[]'::jsonb,
  auto_approve     boolean NOT NULL DEFAULT false,
  rating           numeric(3,2),
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hires_org_idx ON hires (org_id, created_at DESC);
CREATE INDEX hires_division_idx ON hires (division_id);
ALTER TABLE divisions ADD CONSTRAINT divisions_lead_fk FOREIGN KEY (lead_hire_id) REFERENCES hires(id) ON DELETE SET NULL;

CREATE TABLE tasks (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  division_id         uuid REFERENCES divisions(id) ON DELETE CASCADE,
  hire_id             uuid REFERENCES hires(id) ON DELETE SET NULL,
  parent_task_id      uuid REFERENCES tasks(id) ON DELETE CASCADE,
  title               text NOT NULL,
  description         text NOT NULL DEFAULT '',
  status              text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','waiting_approval','done','failed','cancelled')),
  result              jsonb,
  created_by_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_hire_id  uuid REFERENCES hires(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_org_idx ON tasks (org_id, created_at DESC);
CREATE INDEX tasks_division_idx ON tasks (division_id);
CREATE INDEX tasks_hire_idx ON tasks (hire_id);

CREATE TABLE runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('agent','division','workflow')),
  ref_id            uuid NOT NULL,
  task_id           uuid REFERENCES tasks(id) ON DELETE SET NULL,
  parent_run_id     uuid REFERENCES runs(id) ON DELETE SET NULL,
  workflow_version  integer,
  status            text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting_approval','succeeded','failed','cancelled','budget_exhausted')),
  input             jsonb NOT NULL DEFAULT '{}'::jsonb,
  output            jsonb,
  error             text,
  started_at        timestamptz,
  finished_at       timestamptz,
  active_seconds    numeric(14,2) NOT NULL DEFAULT 0,
  cost_usd          numeric(14,6) NOT NULL DEFAULT 0,
  charge_kes        numeric(14,2) NOT NULL DEFAULT 0,
  event_seq         integer NOT NULL DEFAULT 0,
  triggered_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX runs_org_idx ON runs (org_id, created_at DESC);
CREATE INDEX runs_ref_idx ON runs (org_id, kind, ref_id);
CREATE INDEX runs_parent_idx ON runs (parent_run_id);

CREATE TABLE run_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  run_id      uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq         integer NOT NULL,
  type        text NOT NULL CHECK (type IN ('log','llm_call','tool_call','tool_result','delegation','approval_requested','approval_resolved','node_started','node_finished','error','message')),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  at          timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, seq)
);

CREATE TABLE approvals (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  run_id                uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  requested_by_hire_id  uuid REFERENCES hires(id) ON DELETE SET NULL,
  action                jsonb NOT NULL,
  reason                text NOT NULL DEFAULT '',
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  decided_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at            timestamptz,
  comment               text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_org_status_idx ON approvals (org_id, status, created_at DESC);

CREATE TABLE workflows (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  graph        jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
  trigger      jsonb NOT NULL DEFAULT '{"type":"manual"}'::jsonb,
  version      integer NOT NULL DEFAULT 0, -- latest published version (0 = never published)
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workflows_org_idx ON workflows (org_id, created_at DESC);

CREATE TABLE workflow_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workflow_id   uuid NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version       integer NOT NULL,
  graph         jsonb NOT NULL,
  trigger       jsonb NOT NULL DEFAULT '{"type":"manual"}'::jsonb,
  published_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);

CREATE TABLE credentials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name         text NOT NULL,
  connector    text NOT NULL,
  type         text NOT NULL CHECK (type IN ('api_key','oauth2','basic','bearer','custom')),
  ciphertext   text NOT NULL,
  iv           text NOT NULL,
  tag          text NOT NULL,
  key_id       text NOT NULL DEFAULT 'env-v1',
  masked_hint  text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credentials_org_idx ON credentials (org_id);

CREATE TABLE usage_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  run_id          uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  hire_id         uuid REFERENCES hires(id) ON DELETE SET NULL,
  division_id     uuid REFERENCES divisions(id) ON DELETE SET NULL,
  model           text NOT NULL,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  cost_usd        numeric(14,6) NOT NULL DEFAULT 0,
  active_seconds  numeric(14,2) NOT NULL DEFAULT 0,
  charge_kes      numeric(14,2) NOT NULL DEFAULT 0,
  at              timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_org_at_idx ON usage_events (org_id, at DESC);
CREATE INDEX usage_events_run_idx ON usage_events (run_id);

CREATE TABLE invoices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  period_start  timestamptz NOT NULL,
  period_end    timestamptz NOT NULL,
  total_kes     numeric(14,2) NOT NULL DEFAULT 0,
  lines         jsonb NOT NULL DEFAULT '[]'::jsonb,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','paid')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, period_start, period_end)
);

CREATE TABLE audit_logs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid REFERENCES orgs(id) ON DELETE SET NULL,
  actor_user_id  uuid,
  actor_hire_id  uuid,
  action         text NOT NULL,
  target_type    text,
  target_id      text,
  ip             text,
  data           jsonb NOT NULL DEFAULT '{}'::jsonb,
  at             timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_at_idx ON audit_logs (org_id, at DESC);

CREATE TABLE webhook_triggers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workflow_id  uuid NOT NULL UNIQUE REFERENCES workflows(id) ON DELETE CASCADE,
  secret_hash  text NOT NULL,
  path_token   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE custom_connectors (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  key         text NOT NULL,
  manifest    jsonb NOT NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, key)
);

-- ---------------------------------------------------------------------------
-- updated_at triggers
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['orgs','users','sessions','memberships','invitations','agent_templates','division_templates',
    'divisions','hires','tasks','runs','run_events','approvals','workflows','workflow_versions','credentials',
    'usage_events','invoices','webhook_triggers','custom_connectors']
  LOOP
    EXECUTE format('CREATE TRIGGER %I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at()', t, t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY orgs_tenant ON orgs USING (id = kz_current_org()) WITH CHECK (id = kz_current_org());

-- Standard tenant tables: rows visible/writable only within the current org.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships','invitations','divisions','hires','tasks','runs','run_events','approvals',
    'workflows','workflow_versions','credentials','usage_events','invoices','webhook_triggers','custom_connectors']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org())', t || '_tenant', t);
  END LOOP;
END
$$;

-- Catalog tables: global rows (org_id IS NULL) readable by every tenant; writes only to own rows.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_templates','division_templates']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (org_id IS NULL OR org_id = kz_current_org())', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (org_id = kz_current_org())', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org())', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (org_id = kz_current_org())', t || '_delete', t);
  END LOOP;
END
$$;

-- Audit log: tenant-scoped reads; inserts for the current org or org-less (e.g. failed login) rows.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_logs_read ON audit_logs FOR SELECT USING (org_id = kz_current_org());
CREATE POLICY audit_logs_insert ON audit_logs FOR INSERT WITH CHECK (org_id IS NULL OR org_id = kz_current_org());

-- ---------------------------------------------------------------------------
-- SECURITY DEFINER helpers for the few lookups that legitimately happen before a tenant is
-- known (auth, invitations, webhooks, internal run routing, scheduler). They return the
-- minimum columns needed. Owner must be a superuser or BYPASSRLS role (the migration role).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION kz_user_orgs(p_user_id uuid)
RETURNS TABLE (org_id uuid, name text, slug text, kind text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id, o.name, o.slug, o.kind, m.role
  FROM memberships m JOIN orgs o ON o.id = m.org_id
  WHERE m.user_id = p_user_id
  ORDER BY o.kind = 'internal' DESC, o.created_at ASC
$$;

CREATE OR REPLACE FUNCTION kz_invitation_by_token(p_token_hash text)
RETURNS TABLE (id uuid, org_id uuid, email text, role text, expires_at timestamptz, accepted_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT i.id, i.org_id, i.email, i.role, i.expires_at, i.accepted_at FROM invitations i WHERE i.token_hash = p_token_hash
$$;

CREATE OR REPLACE FUNCTION kz_pending_invitations_for_email(p_email text)
RETURNS TABLE (id uuid, org_id uuid, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT i.id, i.org_id, i.role FROM invitations i
  WHERE lower(i.email) = lower(p_email) AND i.accepted_at IS NULL AND i.expires_at > now()
$$;

CREATE OR REPLACE FUNCTION kz_webhook_by_path(p_path_token text)
RETURNS TABLE (id uuid, org_id uuid, workflow_id uuid, secret_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.id, w.org_id, w.workflow_id, w.secret_hash FROM webhook_triggers w WHERE w.path_token = p_path_token
$$;

CREATE OR REPLACE FUNCTION kz_resource_org(p_kind text, p_id uuid)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid;
BEGIN
  IF p_kind = 'run' THEN SELECT org_id INTO v FROM runs WHERE id = p_id;
  ELSIF p_kind = 'task' THEN SELECT org_id INTO v FROM tasks WHERE id = p_id;
  ELSIF p_kind = 'approval' THEN SELECT org_id INTO v FROM approvals WHERE id = p_id;
  ELSE RAISE EXCEPTION 'unknown resource kind %', p_kind;
  END IF;
  RETURN v;
END
$$;

CREATE OR REPLACE FUNCTION kz_scheduled_workflows()
RETURNS TABLE (id uuid, org_id uuid, version integer, trigger jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT w.id, w.org_id, w.version, w.trigger FROM workflows w
  WHERE w.status = 'active' AND w.version > 0 AND w.trigger->>'type' = 'schedule'
$$;

-- ---------------------------------------------------------------------------
-- Grants for the app role
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO kazini_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  orgs, users, sessions, memberships, invitations, agent_templates, division_templates, divisions, hires, tasks,
  runs, run_events, approvals, workflows, workflow_versions, credentials, usage_events, invoices, webhook_triggers,
  custom_connectors
TO kazini_app;
-- Append-only audit log for the app.
GRANT SELECT, INSERT ON audit_logs TO kazini_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM kazini_app;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM kazini_app;

REVOKE ALL ON FUNCTION kz_user_orgs(uuid), kz_invitation_by_token(text), kz_pending_invitations_for_email(text),
  kz_webhook_by_path(text), kz_resource_org(text, uuid), kz_scheduled_workflows() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_user_orgs(uuid), kz_invitation_by_token(text), kz_pending_invitations_for_email(text),
  kz_webhook_by_path(text), kz_resource_org(text, uuid), kz_scheduled_workflows(), kz_current_org() TO kazini_app;
