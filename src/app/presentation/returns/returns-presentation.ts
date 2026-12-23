export function returnErrorMessage(code: string): string {
  const messages = new Map([
    ["HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE", "The historical Bundle components cannot be established. Sellable restock requires manual inventory reconciliation outside this Return flow. The Return, refund request, and unsellable inspection remain available."],
    ["NOT_AUTHORIZED", "Your current membership does not permit this Return action."],
    ["UNAUTHENTICATED", "Sign in again to continue."],
    ["INVALID_FILTER", "One or more Return filters are invalid. Review the Business, Location, state, search, and page values."],
    ["ORDER_NOT_FOUND", "The original Order is unavailable in the selected Business and Location."],
    ["RETURN_NOT_FOUND", "This Return is unavailable in the selected Business and Location."],
    ["REFUND_REQUEST_NOT_FOUND", "This refund request is unavailable or has already been decided. Refresh to see the current state."],
    ["RETURN_QUANTITY_EXCEEDED", "Another Return may have used the remaining quantity. Refresh and check the remaining returnable units."],
    ["OVER_RETURN", "The quantity exceeds the units still returnable. Refresh the Order and try again."],
    ["REFUND_EXCEEDS_PAID", "This amount exceeds the money still refundable. Refresh and check the latest balance."],
    ["REFUND_EXCEEDS_REFUNDABLE", "This amount exceeds the money still refundable. Refresh and check the latest balance."],
    ["INVALID_STATE", "This action is no longer available in the current state. Refresh to see the latest Return and refund status."],
    ["INVALID_QUANTITY", "Use whole-unit quantities that match the current Return state."],
    ["INVALID_REFUND_AMOUNT", "Enter a positive PHP amount within the current refundable capacity."],
    ["IDEMPOTENCY_KEY_CONFLICT", "This attempt key was used with different details. Start a new attempt after checking whether the earlier action completed."],
    ["IDEMPOTENCY_CONFLICT", "This attempt key was used with different details. Start a new attempt after checking whether the earlier action completed."],
    ["INVALID_INPUT", "Check the selected item, whole-unit quantities, reason, amount, and required confirmation."],
    ["NOT_FOUND", "This Return or original Order is unavailable in the selected Business and Location."],
    ["PERSISTENCE_FAILED", "The Return action could not be completed. Refresh to check the current state; no automatic retry was made."],
  ]);
  return messages.get(code) ?? "The action could not be completed. Refresh to check its current state before trying again.";
}
export function wholeQuantity(value: string): bigint | null {
  if (!/^\d+$/u.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}
