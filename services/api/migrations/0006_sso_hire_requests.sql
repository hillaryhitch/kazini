-- 0006: enterprise sign-in (SSO identities, SAML request/replay store, SSO-only lookups) and hire requests.

-- ---------------------------------------------------------------------------
-- Hire requests: a non-admin asks for an agent (template) or a division; an admin approves
-- (which creates the hire with the requested budget) or declines with a note.
-- ---------------------------------------------------------------------------
CREATE TABLE hire_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  requested_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  template_id           uuid REFERENCES agent_templates(id) ON DELETE SET NULL,
  division_template_id  uuid REFERENCES division_templates(id) ON DELETE SET NULL,
  reason                text NOT NULL,
  hours_per_month       integer NOT NULL CHECK (hours_per_month BETWEEN 1 AND 744),
  needed_by             date,
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','cancelled')),
  decided_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at            timestamptz,
  decision_note         text,
  hire_id               uuid REFERENCES hires(id) ON DELETE SET NULL,
  division_id           uuid REFERENCES divisions(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((template_id IS NOT NULL) <> (division_template_id IS NOT NULL) OR status <> 'pending')
);
CREATE INDEX hire_requests_org_status_idx ON hire_requests (org_id, status, created_at DESC);
CREATE INDEX hire_requests_requester_idx ON hire_requests (org_id, requested_by, created_at DESC);
CREATE TRIGGER hire_requests_updated_at BEFORE UPDATE ON hire_requests FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE hire_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE hire_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY hire_requests_tenant ON hire_requests USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE ON hire_requests TO kazini_app;

-- ---------------------------------------------------------------------------
-- External identities: (provider, subject) -> user. Lets SSO match a returning user by the IdP's
-- stable subject instead of a mutable email. Not tenant data (like users and sessions).
-- ---------------------------------------------------------------------------
CREATE TABLE user_identities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  subject     text NOT NULL,
  email       text,
  last_login_at timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);
CREATE INDEX user_identities_user_idx ON user_identities (user_id);
CREATE TRIGGER user_identities_updated_at BEFORE UPDATE ON user_identities FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
GRANT SELECT, INSERT, UPDATE ON user_identities TO kazini_app;

-- ---------------------------------------------------------------------------
-- Short-lived SSO state shared by all api instances: outstanding SAML AuthnRequest ids
-- (InResponseTo check) and consumed assertion ids (replay check). Rows expire; never tenant data.
-- ---------------------------------------------------------------------------
CREATE TABLE auth_sso_state (
  key         text PRIMARY KEY,
  provider    text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('saml_request','saml_assertion')),
  value       text NOT NULL DEFAULT '',
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_sso_state_expires_idx ON auth_sso_state (expires_at);
GRANT SELECT, INSERT, DELETE ON auth_sso_state TO kazini_app;

-- ---------------------------------------------------------------------------
-- Pre-tenant lookups for sign-in (SECURITY DEFINER, minimum columns).
-- ---------------------------------------------------------------------------
-- Org id for a slug (JIT provisioning target configured per SSO provider).
CREATE OR REPLACE FUNCTION kz_org_by_slug(p_slug text)
RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id, o.name FROM orgs o WHERE o.slug = p_slug
$$;

-- Orgs that turned off local passwords for an email domain (orgs.settings.auth = {ssoOnly, domains}).
CREATE OR REPLACE FUNCTION kz_sso_only_orgs_for_domain(p_domain text)
RETURNS TABLE (org_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id FROM orgs o
  WHERE coalesce((o.settings->'auth'->>'ssoOnly')::boolean, false)
    AND jsonb_typeof(o.settings->'auth'->'domains') = 'array'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(o.settings->'auth'->'domains') d WHERE lower(d) = lower(p_domain))
$$;

-- Number of owners in an org (role sync must never remove the last owner).
CREATE OR REPLACE FUNCTION kz_owner_count(p_org_id uuid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::integer FROM memberships m WHERE m.org_id = p_org_id AND m.role = 'owner'
$$;

REVOKE ALL ON FUNCTION kz_org_by_slug(text), kz_sso_only_orgs_for_domain(text), kz_owner_count(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_org_by_slug(text), kz_sso_only_orgs_for_domain(text), kz_owner_count(uuid) TO kazini_app;
