-- The Inventory policies run for inventory_app. Permit that role to invoke the
-- existing Organization security-definer membership helpers used by those
-- policies; the helpers retain their existing definer and search-path safety.
grant execute on function public.current_user_has_active_membership(uuid)
  to inventory_app;
grant execute on function public.current_user_has_any_business_role(
  uuid, public.business_membership_role[]
)
  to inventory_app;
