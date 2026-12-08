-- 0010: agents are named for what they do. Renames the seeded catalogue templates and the hires made from
-- them so databases created before the rename match a fresh seed. Ids and slugs do not change. A hire is only
-- renamed when its name is still the old default ("Relay" or "Relay — Customer Care"); names people chose are left alone.

CREATE TEMP TABLE _agent_rename (slug text, old_name text, new_name text, strip_intro boolean) ON COMMIT DROP;
INSERT INTO _agent_rename VALUES
  ('customer-care-specialist', 'Relay',        'Customer Care',      true),
  ('fraud-analyst',            'Sentinel',     'Fraud Analyst',      true),
  ('data-analyst',             'Vector',       'Data Analyst',       true),
  ('financial-analyst',        'Ledger',       'Finance',            true),
  ('legal-compliance-reviewer','Clause',       'Legal',              true),
  ('copywriter',               'Quill',        'Copywriter',         true),
  ('deep-research-agent',      'Delve',        'Researcher',         false),
  ('competitor-mapping-agent', 'Cartographer', 'Competitor Analyst', false),
  ('simulation-agent',         'Oracle',       'Simulator',          false),
  ('email-management-agent',   'Courier',      'Email Manager',      false),
  ('coding-agent-ide',         'Anvil',        'Coder',              false),
  ('teacher-agent',            'Mentor',       'Teacher',            false);

UPDATE agent_templates t SET
  name = r.new_name,
  system_prompt = CASE
    WHEN r.strip_intro THEN regexp_replace(t.system_prompt, '^You are ' || r.old_name || ', ', 'You are ')
    ELSE regexp_replace(t.system_prompt, '^You are ' || r.old_name || '\y', 'You are ' || r.new_name)
  END
FROM _agent_rename r
WHERE t.org_id IS NULL AND t.slug = r.slug AND t.name = r.old_name;

UPDATE hires h SET
  display_name = CASE WHEN h.display_name = r.old_name THEN r.new_name
                      ELSE r.new_name || substring(h.display_name FROM char_length(r.old_name) + 1) END
FROM _agent_rename r, agent_templates t
WHERE h.template_id = t.id AND t.slug = r.slug AND t.org_id IS NULL
  AND (h.display_name = r.old_name OR h.display_name LIKE r.old_name || ' — %');

-- Seeded hires were named "Relay — Customer Care"; after the first rule that reads "Customer Care — Customer Care".
UPDATE hires SET display_name = 'Customer Care' WHERE display_name = 'Customer Care — Customer Care';
