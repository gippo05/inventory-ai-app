-- ReceiveStock writes the outbox through inventory_app and the transactional
-- outbox verifier/dispatcher must be able to read the immutable event rows.
grant select on public.outbox_events to inventory_app;
