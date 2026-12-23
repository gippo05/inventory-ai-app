import "server-only";

import type { CatalogRequestSelection } from "../../modules/catalog";
import { asBusinessId, asLocationId } from "../../shared/primitives/identifiers";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type CatalogSelectionResult =
  | { readonly ok: true; readonly selection: CatalogRequestSelection }
  | { readonly ok: false; readonly code: "BUSINESS_REQUIRED" | "LOCATION_REQUIRED" | "INVALID_SELECTION" };

function first(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}

export function parseCatalogSelection(values: {
  readonly businessId?: string | readonly string[];
  readonly locationId?: string | readonly string[];
}): CatalogSelectionResult {
  const businessId = first(values.businessId)?.trim();
  const locationId = first(values.locationId)?.trim();
  if (!businessId) return { ok: false, code: "BUSINESS_REQUIRED" };
  if (!locationId) return { ok: false, code: "LOCATION_REQUIRED" };
  if (!UUID_PATTERN.test(businessId) || !UUID_PATTERN.test(locationId)) {
    return { ok: false, code: "INVALID_SELECTION" };
  }
  return {
    ok: true,
    selection: { businessId: asBusinessId(businessId), locationId: asLocationId(locationId) },
  };
}
