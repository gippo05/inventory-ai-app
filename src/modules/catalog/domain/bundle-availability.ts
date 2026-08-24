import { err, ok, type Result } from "../../../shared/primitives/result";
import type { ProductId } from "./identifiers";

export interface BundleComponentRequirement {
  readonly productId: ProductId;
  readonly requiredQuantity: bigint;
}

export type ComponentAvailability = ReadonlyMap<ProductId, bigint>;

export type BundleAvailabilityError =
  | { readonly code: "EMPTY_BUNDLE" }
  | { readonly code: "INVALID_REQUIRED_QUANTITY"; readonly productId: ProductId; readonly quantity: bigint }
  | { readonly code: "DUPLICATE_COMPONENT"; readonly productId: ProductId }
  | { readonly code: "MISSING_COMPONENT_AVAILABILITY"; readonly productId: ProductId }
  | { readonly code: "INVALID_AVAILABLE_QUANTITY"; readonly productId: ProductId; readonly quantity: bigint };

const ZERO = BigInt(0);

export function calculateBundleAvailability(
  components: readonly BundleComponentRequirement[],
  availability: ComponentAvailability,
): Result<bigint, BundleAvailabilityError> {
  if (components.length === 0) return err({ code: "EMPTY_BUNDLE" });

  const seen = new Set<ProductId>();
  let bundleAvailability: bigint | undefined;

  for (const component of components) {
    if (component.requiredQuantity <= ZERO) {
      return err({ code: "INVALID_REQUIRED_QUANTITY", productId: component.productId, quantity: component.requiredQuantity });
    }
    if (seen.has(component.productId)) return err({ code: "DUPLICATE_COMPONENT", productId: component.productId });
    seen.add(component.productId);

    const componentAvailability = availability.get(component.productId);
    if (componentAvailability === undefined) {
      return err({ code: "MISSING_COMPONENT_AVAILABILITY", productId: component.productId });
    }
    if (componentAvailability < ZERO) {
      return err({ code: "INVALID_AVAILABLE_QUANTITY", productId: component.productId, quantity: componentAvailability });
    }

    const possibleBundles = componentAvailability / component.requiredQuantity;
    bundleAvailability = bundleAvailability === undefined || possibleBundles < bundleAvailability
      ? possibleBundles
      : bundleAvailability;
  }

  return ok(bundleAvailability ?? ZERO);
}
