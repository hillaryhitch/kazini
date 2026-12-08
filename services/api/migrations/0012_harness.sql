-- 0012: execution harness per agent template. 'native' = the Kazini agent loop; 'opencode' = the OpenCode CLI run
-- in an isolated ephemeral workspace (ARCHITECTURE section 33). Memory, approvals, billing and the trail stay in Kazini.
ALTER TABLE agent_templates ADD COLUMN harness text NOT NULL DEFAULT 'native' CHECK (harness IN ('native','opencode'));
UPDATE agent_templates SET harness = 'opencode'
 WHERE org_id IS NULL
   AND slug IN ('coding-agent-ide','data-analyst','simulation-agent','deep-research-agent','competitor-mapping-agent');
