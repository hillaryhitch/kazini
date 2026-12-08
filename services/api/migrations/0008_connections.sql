-- 0008: connections. A credential is either shared org-wide (admin) or private to the user who connected it.
-- Templates declare the connections an agent needs; the runtime refuses to work until they are satisfied.

ALTER TABLE credentials ADD COLUMN scope text NOT NULL DEFAULT 'org' CHECK (scope IN ('org','user'));
ALTER TABLE agent_templates ADD COLUMN required_connections text[] NOT NULL DEFAULT '{}';

ALTER TABLE agent_trail DROP CONSTRAINT agent_trail_kind_check;
ALTER TABLE agent_trail ADD CONSTRAINT agent_trail_kind_check CHECK (kind IN (
  'run.started','run.finished','context.built','llm.request','llm.response','decision',
  'tool.call','tool.result','approval.requested','approval.decided','ask.human','ask.answered',
  'delegation.created','delegation.completed','memory.read','memory.write','memory.compacted',
  'policy.denied','workflow.node','trail.purged','gateway.request','run.blocked'));
