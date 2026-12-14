-- Enum addition has its own migration/commit boundary before the new value is used.
alter type public.stock_movement_type add value if not exists 'RETURN_RESTOCK';
