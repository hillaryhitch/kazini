-- Agent trail (ARCHITECTURE.md §15): append-only, tamper-evident record of every agent action,
-- decision and request. Separate from run_events (UI previews) and audit_logs (human platform actions).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE agent_trail (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  seq           bigint NOT NULL CHECK (seq >= 1),
  -- Runs are referenced without FKs on purpose: the trail must outlive (and never be rewritten by)
  -- changes to operational rows.
  run_id        uuid,
  root_run_id   uuid,
  hire_id       uuid,
  division_id   uuid,
  workflow_id   uuid,
  actor         text NOT NULL CHECK (actor IN ('agent','human','system')),
  kind          text NOT NULL CHECK (kind IN (
    'run.started','run.finished','context.built','llm.request','llm.response','decision',
    'tool.call','tool.result','approval.requested','approval.decided','ask.human','ask.answered',
    'delegation.created','delegation.completed','memory.read','memory.write','memory.compacted',
    'policy.denied','workflow.node','trail.purged')),
  summary       text NOT NULL CHECK (char_length(summary) <= 500),
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Sensitive fields: AES-256-GCM, AAD = "<org_id>|<id>". NULL when the entry has none.
  sealed        bytea,
  iv            bytea,
  tag           bytea,
  key_id        text,
  -- Hash chain per org: hash = sha256(prev_hash || canonical_json({seq, run_id, kind, summary, data,
  -- sealed_digest, created_at})) with sealed_digest = sha256(sealed) (hex) or null.
  prev_hash     text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash          text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((sealed IS NULL) = (iv IS NULL) AND (sealed IS NULL) = (tag IS NULL))
);
CREATE UNIQUE INDEX agent_trail_org_seq_uidx ON agent_trail (org_id, seq);
CREATE INDEX agent_trail_run_idx ON agent_trail (org_id, run_id, seq);
CREATE INDEX agent_trail_root_run_idx ON agent_trail (org_id, root_run_id, seq);
CREATE INDEX agent_trail_hire_idx ON agent_trail (org_id, hire_id, seq);
CREATE INDEX agent_trail_division_idx ON agent_trail (org_id, division_id, seq);
CREATE INDEX agent_trail_workflow_idx ON agent_trail (org_id, workflow_id, seq);
CREATE INDEX agent_trail_kind_idx ON agent_trail (org_id, kind, seq);
CREATE INDEX agent_trail_created_idx ON agent_trail (org_id, created_at);
CREATE INDEX agent_trail_summary_trgm ON agent_trail USING gin (summary gin_trgm_ops);

ALTER TABLE agent_trail ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_trail FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_trail_read ON agent_trail FOR SELECT USING (org_id = kz_current_org());
CREATE POLICY agent_trail_insert ON agent_trail FOR INSERT WITH CHECK (org_id = kz_current_org());

-- Append-only for the app: INSERT/SELECT only.
GRANT SELECT, INSERT ON agent_trail TO kazini_app;
REVOKE UPDATE, DELETE, TRUNCATE ON agent_trail FROM kazini_app;

-- Retention (org settings.trail.retentionDays, default 365, clamped 1..3650).
CREATE OR REPLACE FUNCTION kz_trail_retention_days(p_settings jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN coalesce(p_settings->'trail'->>'retentionDays', '') ~ '^[0-9]{1,5}$'
    THEN least(3650, greatest(1, (p_settings->'trail'->>'retentionDays')::integer)) ELSE 365 END
$$;

-- Orgs that have trail entries older than their retention (ids only).
CREATE OR REPLACE FUNCTION kz_trail_purge_candidates()
RETURNS TABLE (org_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id FROM orgs o
  WHERE EXISTS (SELECT 1 FROM agent_trail t WHERE t.org_id = o.id
                AND t.created_at < now() - make_interval(days => kz_trail_retention_days(o.settings)))
$$;

-- Remove the expired PREFIX of the current org's chain (every entry up to the newest expired seq).
-- The caller (same transaction) then appends a trail.purged checkpoint holding the last purged hash,
-- so verification can start from the first remaining entry. Only the current tenant is affected and
-- only entries older than that tenant's retention can ever be removed.
CREATE OR REPLACE FUNCTION kz_trail_purge_prefix()
RETURNS TABLE (purged_through_seq bigint, last_purged_hash text, purged_count bigint, cutoff timestamptz, retention_days integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_org uuid := kz_current_org();
  v_days integer;
  v_cutoff timestamptz;
  v_upto bigint;
  v_hash text;
  v_count bigint;
BEGIN
  IF v_org IS NULL THEN RAISE EXCEPTION 'kz_trail_purge_prefix: no current org'; END IF;
  PERFORM pg_advisory_xact_lock(7215, hashtext(v_org::text));
  SELECT kz_trail_retention_days(o.settings) INTO v_days FROM orgs o WHERE o.id = v_org;
  IF v_days IS NULL THEN RETURN; END IF;
  v_cutoff := now() - make_interval(days => v_days);
  SELECT max(t.seq) INTO v_upto FROM agent_trail t WHERE t.org_id = v_org AND t.created_at < v_cutoff;
  IF v_upto IS NULL THEN RETURN; END IF;
  SELECT t.hash INTO v_hash FROM agent_trail t WHERE t.org_id = v_org AND t.seq = v_upto;
  DELETE FROM agent_trail t WHERE t.org_id = v_org AND t.seq <= v_upto;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN QUERY SELECT v_upto, v_hash, v_count, v_cutoff, v_days;
END
$$;

REVOKE ALL ON FUNCTION kz_trail_purge_candidates(), kz_trail_purge_prefix() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_trail_purge_candidates(), kz_trail_purge_prefix(), kz_trail_retention_days(jsonb) TO kazini_app;
