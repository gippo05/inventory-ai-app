create policy outbox_events_select_active_member
  on public.outbox_events for select to inventory_app
  using (public.current_user_has_active_membership(business_id));
