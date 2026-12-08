-- 0017: Handsfree (Freehand) as a second execution harness (docs/HANDSFREE.md).
-- A template's harness may now be 'handsfree', and a hire can override its template's harness (opencode <-> handsfree).
-- NULL on the hire = use the template's harness. Native templates cannot be switched (they have no workspace); the API enforces that.
ALTER TABLE agent_templates DROP CONSTRAINT IF EXISTS agent_templates_harness_check;
ALTER TABLE agent_templates ADD CONSTRAINT agent_templates_harness_check CHECK (harness IN ('native','opencode','handsfree'));
ALTER TABLE hires ADD COLUMN harness text CHECK (harness IN ('opencode','handsfree'));
