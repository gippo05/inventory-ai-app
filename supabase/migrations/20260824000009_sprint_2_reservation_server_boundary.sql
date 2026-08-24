-- Permit the internal reservation lifecycle to run for PROCESS_SALES actors
-- without widening direct ReceiveStock or AdjustStock administration. The
-- marker is transaction-local and is set only by the server-side Inventory
-- reservation capabilities.

grant usage on type public.stock_movement_type to inventory_app;

alter policy inventory_positions_insert_manager_or_owner
  on public.inventory_positions
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy inventory_positions_update_manager_or_owner
  on public.inventory_positions
  using (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  )
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy stock_movements_insert_manager_or_owner
  on public.stock_movements
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) = 'inventory.consume'
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy idempotency_records_insert_manager_or_owner
  on public.idempotency_records
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy idempotency_records_update_manager_or_owner
  on public.idempotency_records
  using (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  )
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy outbox_events_insert_manager_or_owner
  on public.outbox_events
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy stock_reservations_insert_manager_or_owner
  on public.stock_reservations
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );

alter policy stock_reservations_update_manager_or_owner
  on public.stock_reservations
  using (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  )
  with check (
    public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
    )
    or (
      current_setting('request.inventory_internal_operation', true) in (
        'inventory.reserve',
        'inventory.reserve-bundle',
        'inventory.release',
        'inventory.consume'
      )
      and public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
      )
    )
  );
