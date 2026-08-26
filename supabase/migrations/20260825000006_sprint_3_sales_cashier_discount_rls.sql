-- Sprint 3C/3D acceptance remediation: Cashiers may complete sales only with
-- zero manual discount. Owner/Manager discount capability remains explicit.
alter policy order_items_insert_sales_operation
  on public.order_items
  with check (
    current_setting('request.sales_internal_operation', true) = 'sales.complete-physical-sale'
    and public.current_user_has_any_business_role(
      business_id, array['OWNER', 'MANAGER', 'CASHIER']::public.business_membership_role[]
    )
    and (
      manual_discount_per_unit_minor = 0
      or public.current_user_has_any_business_role(
        business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
      )
    )
  );
