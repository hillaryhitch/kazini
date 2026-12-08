-- 0007: template features (gateway / learner), IDE gateway keys and per-request gateway log, trail kind 'gateway.request'.

ALTER TABLE agent_templates ADD COLUMN features text[] NOT NULL DEFAULT '{}';

ALTER TABLE agent_trail DROP CONSTRAINT agent_trail_kind_check;
ALTER TABLE agent_trail ADD CONSTRAINT agent_trail_kind_check CHECK (kind IN (
  'run.started','run.finished','context.built','llm.request','llm.response','decision',
  'tool.call','tool.result','approval.requested','approval.decided','ask.human','ask.answered',
  'delegation.created','delegation.completed','memory.read','memory.write','memory.compacted',
  'policy.denied','workflow.node','trail.purged','gateway.request'));

-- One key = one credential for the IDE gateway. Only the sha256 of the key is stored (keys carry 32 random bytes,
-- so an unsalted fast hash is appropriate); `prefix` is the non-secret display fragment.
CREATE TABLE gateway_keys (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  hire_id         uuid NOT NULL REFERENCES hires(id) ON DELETE CASCADE,
  run_id          uuid REFERENCES runs(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  label           text NOT NULL DEFAULT '',
  prefix          text NOT NULL,
  key_hash        text NOT NULL UNIQUE,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  -- Rotation grace: an old key keeps working until this time, then is treated as revoked.
  expires_at      timestamptz,
  ip_allowlist    text[] NOT NULL DEFAULT '{}',
  rate_limit_per_min integer NOT NULL DEFAULT 60 CHECK (rate_limit_per_min BETWEEN 1 AND 6000),
  last_used_at    timestamptz,
  request_count   bigint NOT NULL DEFAULT 0,
  input_tokens    bigint NOT NULL DEFAULT 0,
  output_tokens   bigint NOT NULL DEFAULT 0,
  rotated_from    uuid,
  revoked_at      timestamptz,
  revoked_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gateway_keys_hire_idx ON gateway_keys (org_id, hire_id, created_at DESC);
CREATE TRIGGER gateway_keys_updated_at BEFORE UPDATE ON gateway_keys FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
ALTER TABLE gateway_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY gateway_keys_tenant ON gateway_keys USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT, UPDATE ON gateway_keys TO kazini_app;

CREATE TABLE gateway_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  key_id          uuid NOT NULL REFERENCES gateway_keys(id) ON DELETE CASCADE,
  hire_id         uuid NOT NULL REFERENCES hires(id) ON DELETE CASCADE,
  api             text NOT NULL CHECK (api IN ('anthropic','openai')),
  model           text NOT NULL,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  latency_ms      integer NOT NULL DEFAULT 0,
  status          integer NOT NULL,
  error_code      text,
  screened        text,
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gateway_requests_key_at_idx ON gateway_requests (org_id, key_id, at DESC);
ALTER TABLE gateway_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY gateway_requests_tenant ON gateway_requests USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT ON gateway_requests TO kazini_app;

-- The gateway authenticates before any tenant is known: resolve a key by its hash without RLS.
-- Returns the minimum needed to decide; secrets never leave the table (only the hash is ever stored).
CREATE FUNCTION kz_gateway_key_lookup(p_hash text)
RETURNS TABLE (id uuid, org_id uuid, hire_id uuid, status text, expires_at timestamptz, ip_allowlist text[], rate_limit_per_min integer)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
  SELECT k.id, k.org_id, k.hire_id, k.status, k.expires_at, k.ip_allowlist, k.rate_limit_per_min
  FROM gateway_keys k WHERE k.key_hash = p_hash LIMIT 1
$$;
REVOKE ALL ON FUNCTION kz_gateway_key_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_gateway_key_lookup(text) TO kazini_app;

-- Run artifacts: durable outputs an agent saves during a run (reports, market maps, simulation models + inputs, learning plans, lessons).
-- `content` is text (JSON for structured kinds, markdown for reports); versioned by (hire, name) so a model can be re-run and revised.
CREATE TABLE run_artifacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  run_id      uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  hire_id     uuid REFERENCES hires(id) ON DELETE SET NULL,
  task_id     uuid,
  kind        text NOT NULL CHECK (kind IN ('report','market-map','comparison','simulation','learning-plan','lesson','quiz-result','digest','data')),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  version     integer NOT NULL DEFAULT 1,
  content     text NOT NULL CHECK (char_length(content) <= 524288),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_artifacts_run_idx ON run_artifacts (org_id, run_id, created_at);
CREATE INDEX run_artifacts_hire_idx ON run_artifacts (org_id, hire_id, kind, created_at DESC);
ALTER TABLE run_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY run_artifacts_tenant ON run_artifacts USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
GRANT SELECT, INSERT ON run_artifacts TO kazini_app;
