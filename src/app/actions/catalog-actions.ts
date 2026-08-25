"use server";

import { revalidatePath } from "next/cache";
import {
  CatalogApplicationError,
  asBundleId,
  asProductId,
  createCatalogRequestRuntime,
  type BundleComponentView,
  type CatalogRequestSelection,
} from "../../modules/catalog";
import { V1_OPERATING_CURRENCY, defineCurrency, parseDecimalMoney, type Money } from "../../shared/primitives/money";
import type { CatalogMutationState } from "../presentation/catalog";
import { parseCatalogSelection } from "../server/catalog-selection";
import { createRequestSupabaseClient } from "../server/supabase";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class CatalogFormError extends Error {}

function value(formData: FormData, name: string): string {
  const candidate = formData.get(name);
  return typeof candidate === "string" ? candidate.trim() : "";
}

function validatedSelection(selection: CatalogRequestSelection): CatalogRequestSelection {
  const result = parseCatalogSelection({ businessId: selection.businessId, locationId: selection.locationId });
  if (!result.ok) throw new CatalogFormError("The selected Business or Location is invalid.");
  return result.selection;
}

function minorUnitDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    throw new CatalogFormError("Enter a valid three-letter currency code.");
  }
}

function optionalMoney(raw: string, currency: string): Money | null {
  if (!raw) return null;
  if (currency !== V1_OPERATING_CURRENCY) throw new CatalogFormError(`V1 Catalog pricing must use ${V1_OPERATING_CURRENCY}.`);
  const parsed = parseDecimalMoney(raw, defineCurrency(currency, minorUnitDigits(currency)));
  if (!parsed.ok || parsed.value.isNegative()) throw new CatalogFormError("Enter a nonnegative amount with valid currency precision.");
  return parsed.value;
}

function components(formData: FormData): readonly BundleComponentView[] {
  const productIds = formData.getAll("componentProductId");
  const quantities = formData.getAll("componentQuantity");
  if (productIds.length === 0 || productIds.length !== quantities.length) {
    throw new CatalogFormError("Add at least one valid bundle component.");
  }
  return productIds.map((candidate, index) => {
    const productId = typeof candidate === "string" ? candidate.trim() : "";
    const quantity = typeof quantities[index] === "string" ? quantities[index].trim() : "";
    if (!UUID_PATTERN.test(productId) || !/^[1-9]\d*$/.test(quantity)) {
      throw new CatalogFormError("Every bundle component needs a Product and a positive whole quantity.");
    }
    return { productId: asProductId(productId), requiredQuantity: BigInt(quantity) };
  });
}

function failure(error: unknown): CatalogMutationState {
  if (error instanceof CatalogFormError) return { status: "ERROR", message: error.message };
  if (error instanceof CatalogApplicationError) {
    if (error.code === "UNAUTHENTICATED") return { status: "ERROR", message: "Your session is no longer authenticated. Sign in and try again." };
    if (error.code === "NOT_AUTHORIZED") return { status: "ERROR", message: "Your current membership cannot perform this Catalog action." };
    if (error.code === "CONFLICT") return { status: "ERROR", message: "That SKU is already in use by a Product or Bundle." };
    if (error.code === "INVALID_REFERENCE") return { status: "ERROR", message: "A selected Product is unavailable for this Business." };
    if (error.code === "INVALID_STATE") return { status: "ERROR", message: "The Catalog item changed and can no longer be updated." };
    if (error.code === "NOT_FOUND") return { status: "ERROR", message: "The Catalog item was not found." };
    if (error.code === "VALIDATION_FAILED") return { status: "ERROR", message: "Review the Catalog values and try again." };
  }
  return { status: "ERROR", message: "The Catalog action could not be completed. No partial change was kept." };
}

async function mutate(
  selection: CatalogRequestSelection,
  work: (runtime: Awaited<ReturnType<typeof createCatalogRequestRuntime>>) => Promise<void>,
): Promise<CatalogMutationState> {
  let runtime: Awaited<ReturnType<typeof createCatalogRequestRuntime>> | undefined;
  try {
    const verifiedSelection = validatedSelection(selection);
    const supabase = await createRequestSupabaseClient();
    runtime = await createCatalogRequestRuntime(supabase, verifiedSelection);
    await work(runtime);
    revalidatePath("/");
    return { status: "SUCCESS", message: "Catalog saved." };
  } catch (error) {
    return failure(error);
  } finally {
    await runtime?.close();
  }
}

export async function createProductAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  try {
    const sku = value(formData, "sku");
    const name = value(formData, "name");
    const category = value(formData, "category");
    const currency = value(formData, "currency").toUpperCase();
    const currentCost = optionalMoney(value(formData, "cost"), currency);
    const currentRetailPrice = optionalMoney(value(formData, "retailPrice"), currency);
    const currentTechnicianPrice = optionalMoney(value(formData, "technicianPrice"), currency);
    if (!sku || !name || !category) return { status: "ERROR", message: "SKU, name, and category are required." };

    return mutate(selection, async (runtime) => {
      const context = await runtime.getExecutionContext();
      await runtime.commands.createProduct({
        businessId: context.businessId,
        sku,
        name,
        category,
        currentCost,
        currentRetailPrice,
        currentTechnicianPrice,
      });
    });
  } catch (error) {
    return failure(error);
  }
}

export async function createBundleAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  try {
    const sku = value(formData, "sku");
    const name = value(formData, "name");
    const currency = value(formData, "currency").toUpperCase();
    const currentRetailPrice = optionalMoney(value(formData, "retailPrice"), currency);
    const currentTechnicianPrice = optionalMoney(value(formData, "technicianPrice"), currency);
    const bundleComponents = components(formData);
    if (!sku || !name) return { status: "ERROR", message: "SKU and name are required." };
    return mutate(selection, async (runtime) => {
      const context = await runtime.getExecutionContext();
      await runtime.commands.createBundle({
        businessId: context.businessId,
        sku,
        name,
        currentRetailPrice,
        currentTechnicianPrice,
        components: bundleComponents,
      });
    });
  } catch (error) {
    return failure(error);
  }
}

export async function updateProductPricingAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  try {
    const itemId = value(formData, "itemId");
    if (!UUID_PATTERN.test(itemId)) return { status: "ERROR", message: "The Catalog item identifier is invalid." };
    const currency = value(formData, "currency").toUpperCase() || V1_OPERATING_CURRENCY;
    const currentCost = optionalMoney(value(formData, "cost"), currency);
    const currentRetailPrice = optionalMoney(value(formData, "retailPrice"), currency);
    const currentTechnicianPrice = optionalMoney(value(formData, "technicianPrice"), currency);
    return mutate(selection, async (runtime) => {
      const context = await runtime.getExecutionContext();
      await runtime.commands.updateProduct({
        businessId: context.businessId,
        productId: asProductId(itemId),
        currentCost,
        currentRetailPrice,
        currentTechnicianPrice,
      });
    });
  } catch (error) {
    return failure(error);
  }
}

export async function updateBundlePricingAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  try {
    const itemId = value(formData, "itemId");
    if (!UUID_PATTERN.test(itemId)) return { status: "ERROR", message: "The Catalog item identifier is invalid." };
    const currency = value(formData, "currency").toUpperCase() || V1_OPERATING_CURRENCY;
    const currentRetailPrice = optionalMoney(value(formData, "retailPrice"), currency);
    const currentTechnicianPrice = optionalMoney(value(formData, "technicianPrice"), currency);
    return mutate(selection, async (runtime) => {
      const context = await runtime.getExecutionContext();
      await runtime.commands.updateBundle({
        businessId: context.businessId,
        bundleId: asBundleId(itemId),
        currentRetailPrice,
        currentTechnicianPrice,
      });
    });
  } catch (error) {
    return failure(error);
  }
}

async function archive(
  selection: CatalogRequestSelection,
  formData: FormData,
  kind: "PRODUCT" | "BUNDLE",
): Promise<CatalogMutationState> {
  const itemId = value(formData, "itemId");
  if (!UUID_PATTERN.test(itemId)) return { status: "ERROR", message: "The Catalog item identifier is invalid." };
  return mutate(selection, async (runtime) => {
    const context = await runtime.getExecutionContext();
    if (kind === "PRODUCT") await runtime.commands.archiveProduct(context.businessId, asProductId(itemId));
    else await runtime.commands.archiveBundle(context.businessId, asBundleId(itemId));
  });
}

export async function archiveProductAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  return archive(selection, formData, "PRODUCT");
}

export async function archiveBundleAction(
  selection: CatalogRequestSelection,
  _previous: CatalogMutationState,
  formData: FormData,
): Promise<CatalogMutationState> {
  return archive(selection, formData, "BUNDLE");
}
