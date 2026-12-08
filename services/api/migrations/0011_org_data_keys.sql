-- 0011: per-organisation data keys for the KMS key provider (envelope encryption).
-- Each row holds one data key, wrapped (encrypted) by a KMS customer master key. The plaintext data key never
-- touches the database. key ids stored with ciphertext look like 'kms:<org_id>:<version>'.
CREATE TABLE org_data_keys (
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  version     integer NOT NULL CHECK (version >= 1),
  kms_key_id  text NOT NULL,
  wrapped_key text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, version)
);
ALTER TABLE org_data_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_data_keys_read ON org_data_keys FOR SELECT USING (org_id = kz_current_org());
CREATE POLICY org_data_keys_insert ON org_data_keys FOR INSERT WITH CHECK (org_id = kz_current_org());
-- The app can read and add keys (rotation); it cannot rewrite or delete them. Re-wrapping under a new CMK is an
-- operator task run with the owner connection (src/db/keys.ts).
GRANT SELECT, INSERT ON org_data_keys TO kazini_app;
