-- 0009: imported agents. A template can wrap an agent that runs elsewhere (A2A, MCP, OpenAI-compatible,
-- webhook, AgentCore, Copilot Studio, Vertex). Imported agents are untrusted: they run through the
-- normal run pipeline (budget, hours, approvals, trail) with their output screened.

ALTER TABLE agent_templates
  ADD COLUMN kind text NOT NULL DEFAULT 'native' CHECK (kind IN ('native','imported')),
  ADD COLUMN import_source jsonb,
  ADD COLUMN import_credential_id uuid,
  ADD COLUMN risk text NOT NULL DEFAULT 'low' CHECK (risk IN ('low','high')),
  ADD COLUMN data_access text[] NOT NULL DEFAULT '{}';
