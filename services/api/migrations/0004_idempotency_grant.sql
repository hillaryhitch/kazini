-- Expired idempotency keys are overwritten in place (ON CONFLICT DO UPDATE needs UPDATE).
GRANT UPDATE ON idempotency_keys TO kazini_app;
