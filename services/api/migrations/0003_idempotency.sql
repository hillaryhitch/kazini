-- Idempotency for runtime -> api internal calls (x-kz-idempotency-key, 24h TTL).
-- Not a tenant table: only reachable through /internal (service token); stores the response so
-- retries of the same request get the same answer without repeating side effects.
CREATE TABLE idempotency_keys (
  route        text NOT NULL,
  key          text NOT NULL,
  status_code  integer NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
GRANT SELECT, INSERT, DELETE ON idempotency_keys TO kazini_app;
