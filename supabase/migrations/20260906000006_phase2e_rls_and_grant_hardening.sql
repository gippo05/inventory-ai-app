-- Phase 2E: additive RLS policy correction and platform_health grant hardening.
alter policy businesses_select_active_member
  on public.businesses
  using (
    public.current_user_has_active_membership(id)
    or (
      created_by = auth.uid()
      and bootstrap_completed_at is null
      and (
        public.current_user_can_bootstrap_business(id)
        or not public.current_user_is_business_creator(id)
      )
    )
  );

revoke all on table public.platform_health from public, anon, authenticated;
