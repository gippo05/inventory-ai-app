-- Sprint 2 keeps the transaction and explicit application transitions
-- authoritative. Do not add a new database mutation protocol or trigger for
-- this first ReceiveStock pair.
drop trigger if exists stock_movements_reject_mutation on public.stock_movements;
drop trigger if exists outbox_events_reject_mutation on public.outbox_events;
drop function if exists public.reject_inventory_immutable_record_mutation();
