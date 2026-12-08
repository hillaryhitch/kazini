-- Agent memory (ARCHITECTURE.md §14)
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- New run event types.
ALTER TABLE run_events DROP CONSTRAINT IF EXISTS run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN (
  'log','llm_call','tool_call','tool_result','delegation','approval_requested','approval_resolved',
  'node_started','node_finished','error','message','memory_retrieved','memory_written','memory_compacted'));

-- Short-term memory: full per-session (run) transcripts.
CREATE TABLE memory_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  session_id      uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  hire_id         uuid REFERENCES hires(id) ON DELETE SET NULL,
  role            text NOT NULL CHECK (role IN ('system','user','assistant','tool','summary')),
  content         text NOT NULL,
  token_estimate  integer NOT NULL DEFAULT 0,
  seq             integer NOT NULL,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, seq)
);
CREATE INDEX memory_events_org_session_idx ON memory_events (org_id, session_id, seq);
CREATE INDEX memory_events_expires_idx ON memory_events (expires_at);
CREATE INDEX memory_events_content_trgm ON memory_events USING gin (content gin_trgm_ops);

-- Per-session sequence counter lives on runs (memory_seq) so appends are atomic.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS memory_seq integer NOT NULL DEFAULT 0;

-- Long-term memory.
CREATE TABLE memory_records (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  namespace         text NOT NULL CHECK (namespace ~ '^(org|division|hire|user|workflow)/[0-9a-f-]{36}$'),
  scope             text NOT NULL CHECK (scope IN ('org','division','hire','user','workflow')),
  scope_id          uuid,
  strategy          text NOT NULL CHECK (strategy IN ('semantic','preference','summary','episodic')),
  content           text NOT NULL,
  embedding         vector(1024),
  importance        real NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
  confidence        real NOT NULL DEFAULT 0.7 CHECK (confidence >= 0 AND confidence <= 1),
  trust             text NOT NULL DEFAULT 'unverified' CHECK (trust IN ('verified','unverified')),
  source            jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb, -- e.g. {redactions:{email:1}, mergedCount:2}
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','deleted')),
  superseded_by     uuid REFERENCES memory_records(id) ON DELETE SET NULL,
  expires_at        timestamptz,
  deleted_at        timestamptz,
  last_accessed_at  timestamptz,
  access_count      integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_records_ns_idx ON memory_records (org_id, namespace, status);
CREATE INDEX memory_records_created_idx ON memory_records (org_id, created_at DESC);
CREATE INDEX memory_records_embedding_hnsw ON memory_records USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_records_content_trgm ON memory_records USING gin (content gin_trgm_ops);
CREATE INDEX memory_records_source_run_idx ON memory_records ((source->>'runId'));

CREATE TRIGGER memory_events_updated_at BEFORE UPDATE ON memory_events FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();
CREATE TRIGGER memory_records_updated_at BEFORE UPDATE ON memory_records FOR EACH ROW EXECUTE FUNCTION kz_set_updated_at();

ALTER TABLE memory_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_events FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_events_tenant ON memory_events USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());
ALTER TABLE memory_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_records FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_records_tenant ON memory_records USING (org_id = kz_current_org()) WITH CHECK (org_id = kz_current_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON memory_events, memory_records TO kazini_app;

-- Global maintenance log (no tenant data: counts only).
CREATE TABLE memory_purge_log (
  id              bigserial PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  events_purged   bigint NOT NULL DEFAULT 0,
  records_purged  bigint NOT NULL DEFAULT 0
);
GRANT SELECT ON memory_purge_log TO kazini_app;

-- Hourly purge runs across all tenants; a narrowly scoped definer function does the deletes and
-- returns counts only (no tenant data leaves the function).
CREATE OR REPLACE FUNCTION kz_memory_purge()
RETURNS TABLE (events_purged bigint, records_purged bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e bigint; r bigint;
BEGIN
  DELETE FROM memory_events WHERE expires_at <= now();
  GET DIAGNOSTICS e = ROW_COUNT;
  -- Soft-deleted rows are hard-purged after 7 days; expired active rows are purged immediately.
  DELETE FROM memory_records
   WHERE (status = 'deleted' AND coalesce(deleted_at, updated_at) <= now() - interval '7 days')
      OR (expires_at IS NOT NULL AND expires_at <= now());
  GET DIAGNOSTICS r = ROW_COUNT;
  INSERT INTO memory_purge_log (events_purged, records_purged) VALUES (e, r);
  RETURN QUERY SELECT e, r;
END
$$;
REVOKE ALL ON FUNCTION kz_memory_purge() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kz_memory_purge() TO kazini_app;
