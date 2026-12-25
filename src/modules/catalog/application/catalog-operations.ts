import { Capability, hasCapability } from "../../organization";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { BusinessId } from "../../../shared/primitives/identifiers";
import { Money, requireV1OperatingCurrency } from "../../../shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../../shared/primitives/transaction";
import type { BundleId, ProductId, ProductImageId } from "../domain/identifiers";
import type { ObjectKey, Sha256Hex } from "./ports/object-storage";

export type CatalogItemStatus = "ACTIVE" | "INACTIVE";

export interface CatalogExecutionContextProvider {
  getExecutionContext(): Promise<ExecutionContext | null>;
}

export interface ProductImageView {
  readonly id: ProductImageId;
  readonly objectKey: ObjectKey;
  readonly contentType: "image/webp";
  readonly byteLength: bigint;
  readonly width: number;
  readonly height: number;
  readonly sha256: Sha256Hex;
  readonly sortOrder: number;
  readonly isPrimary: boolean;
  readonly createdAt: Date;
}

export interface ProductView {
  readonly id: ProductId;
  readonly businessId: BusinessId;
  readonly sku: string;
  readonly name: string;
  readonly category: string;
  readonly status: CatalogItemStatus;
  readonly currentCost: Money | null;
  readonly currentRetailPrice: Money | null;
  readonly currentTechnicianPrice: Money | null;
  readonly archivedAt: Date | null;
  readonly images: readonly ProductImageView[];
}

export interface BundleComponentView {
  readonly productId: ProductId;
  readonly requiredQuantity: bigint;
}

export interface BundleView {
  readonly id: BundleId;
  readonly businessId: BusinessId;
  readonly sku: string;
  readonly name: string;
  readonly status: CatalogItemStatus;
  readonly currentRetailPrice: Money | null;
  readonly currentTechnicianPrice: Money | null;
  readonly archivedAt: Date | null;
  readonly components: readonly BundleComponentView[];
}

export type CatalogPriceKind =
  | "PRODUCT_COST"
  | "PRODUCT_RETAIL_PRICE"
  | "PRODUCT_TECHNICIAN_PRICE"
  | "BUNDLE_RETAIL_PRICE"
  | "BUNDLE_TECHNICIAN_PRICE";

export interface CatalogPriceHistoryEntry {
  readonly revision: bigint;
  readonly priceKind: CatalogPriceKind;
  readonly money: Money | null;
  readonly effectiveAt: Date;
}

export interface CreateProductCommand {
  readonly businessId: BusinessId;
  readonly sku: string;
  readonly name: string;
  readonly category: string;
  readonly currentCost?: Money | null;
  readonly currentRetailPrice?: Money | null;
  readonly currentTechnicianPrice?: Money | null;
}

export interface UpdateProductCommand {
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly sku?: string;
  readonly name?: string;
  readonly category?: string;
  readonly status?: CatalogItemStatus;
  readonly currentCost?: Money | null;
  readonly currentRetailPrice?: Money | null;
  readonly currentTechnicianPrice?: Money | null;
}

export interface CreateBundleCommand {
  readonly businessId: BusinessId;
  readonly sku: string;
  readonly name: string;
  readonly currentRetailPrice?: Money | null;
  readonly currentTechnicianPrice?: Money | null;
  readonly components: readonly BundleComponentView[];
}

export interface UpdateBundleCommand {
  readonly businessId: BusinessId;
  readonly bundleId: BundleId;
  readonly sku?: string;
  readonly name?: string;
  readonly status?: CatalogItemStatus;
  readonly currentRetailPrice?: Money | null;
  readonly currentTechnicianPrice?: Money | null;
}

export interface CatalogRepository {
  createProduct(input: Omit<CreateProductCommand, "currentCost" | "currentRetailPrice" | "currentTechnicianPrice"> & {
    readonly currentCost: Money | null;
    readonly currentRetailPrice: Money | null;
    readonly currentTechnicianPrice: Money | null;
  }): Promise<ProductView>;
  lockProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null>;
  lockProductForCommerce(businessId: BusinessId, productId: ProductId): Promise<ProductView | null>;
  updateProduct(productId: ProductId, changes: Omit<UpdateProductCommand, "businessId" | "productId">): Promise<ProductView | null>;
  archiveProduct(productId: ProductId): Promise<ProductView | null>;
  createBundle(input: Omit<CreateBundleCommand, "currentRetailPrice" | "currentTechnicianPrice"> & {
    readonly currentRetailPrice: Money | null;
    readonly currentTechnicianPrice: Money | null;
  }): Promise<BundleView>;
  lockBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null>;
  lockBundleForCommerce(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null>;
  updateBundle(bundleId: BundleId, changes: Omit<UpdateBundleCommand, "businessId" | "bundleId">): Promise<BundleView | null>;
  archiveBundle(bundleId: BundleId): Promise<BundleView | null>;
  replaceBundleComponents(bundleId: BundleId, businessId: BusinessId, components: readonly BundleComponentView[]): Promise<void>;
  listProducts(businessId: BusinessId): Promise<readonly ProductView[]>;
  getProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null>;
  listBundles(businessId: BusinessId): Promise<readonly BundleView[]>;
  getBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null>;
  listPriceHistory(businessId: BusinessId, target: PriceHistoryTarget): Promise<readonly CatalogPriceHistoryEntry[]>;
}

export interface CatalogRepositoryFactory {
  forTransaction(context: TransactionContext): CatalogRepository;
}

export type CatalogRepositoryErrorCode = "NOT_AUTHORIZED" | "CONFLICT" | "INVALID_REFERENCE" | "INVALID_STATE" | "PERSISTENCE_FAILED";

export class CatalogRepositoryError extends Error {
  constructor(readonly code: CatalogRepositoryErrorCode, readonly transactionAborted = false) {
    super(`Catalog persistence failed: ${code}`);
    this.name = "CatalogRepositoryError";
  }
}

export type CatalogApplicationErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_REFERENCE"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class CatalogApplicationError extends Error {
  constructor(readonly code: CatalogApplicationErrorCode) {
    super(`Catalog operation failed: ${code}`);
    this.name = "CatalogApplicationError";
  }
}

export type PriceHistoryTarget =
  | { readonly kind: "PRODUCT"; readonly id: ProductId }
  | { readonly kind: "BUNDLE"; readonly id: BundleId };

export type CatalogCommercePriceTier = "RETAIL" | "TECHNICIAN";

export interface CatalogCommerceProductTarget {
  readonly targetType: "PRODUCT";
  readonly productId: ProductId;
  readonly businessId: BusinessId;
  readonly name: string;
  readonly sku: string;
  readonly currentRetailPrice: Money | null;
  readonly currentTechnicianPrice: Money | null;
  readonly currentCost: Money | null;
}

export interface CatalogCommerceBundleTarget {
  readonly targetType: "BUNDLE";
  readonly bundleId: BundleId;
  readonly businessId: BusinessId;
  readonly name: string;
  readonly sku: string;
  readonly currentRetailPrice: Money | null;
  readonly currentTechnicianPrice: Money | null;
  readonly currentCost: null;
  readonly components: readonly BundleComponentView[];
}

export type CatalogCommerceTarget = CatalogCommerceProductTarget | CatalogCommerceBundleTarget;

export interface CatalogCommercePriceResolution {
  readonly tier: CatalogCommercePriceTier;
  readonly currentPrice: Money | null;
  readonly configured: boolean;
  /** null means no browser expectation was supplied; it is never authoritative. */
  readonly matchesExpected: boolean | null;
}

export interface CatalogCommerceReader {
  resolveProduct(businessId: BusinessId, productId: ProductId): Promise<CatalogCommerceProductTarget | null>;
  resolveBundle(businessId: BusinessId, bundleId: BundleId): Promise<CatalogCommerceBundleTarget | null>;
  resolvePrice(input: {
    readonly businessId: BusinessId;
    readonly target: PriceHistoryTarget;
    readonly tier: CatalogCommercePriceTier;
    readonly expectedDisplayedPrice?: Money | null;
  }): Promise<CatalogCommercePriceResolution | null>;
}

export interface CatalogCommerceReaderFactory {
  forTransaction(context: TransactionContext): CatalogCommerceReader;
}

/**
 * Application-only Catalog reader for a transaction owned by a caller such
 * as future Sales. It performs no transaction lifecycle work and exposes no
 * persistence-provider types.
 */
export class TransactionBoundCatalogCommerceReaderFactory implements CatalogCommerceReaderFactory {
  constructor(private readonly repositories: CatalogRepositoryFactory) {}

  forTransaction(context: TransactionContext): CatalogCommerceReader {
    return new TransactionBoundCatalogCommerceReader(this.repositories.forTransaction(context));
  }
}

class TransactionBoundCatalogCommerceReader implements CatalogCommerceReader {
  constructor(private readonly repository: CatalogRepository) {}

  async resolveProduct(businessId: BusinessId, productId: ProductId): Promise<CatalogCommerceProductTarget | null> {
    const product = await this.repository.lockProductForCommerce(businessId, productId);
    if (!product || product.status !== "ACTIVE" || product.archivedAt) return null;
    return {
      targetType: "PRODUCT",
      productId: product.id,
      businessId: product.businessId,
      name: product.name,
      sku: product.sku,
      currentRetailPrice: product.currentRetailPrice,
      currentTechnicianPrice: product.currentTechnicianPrice,
      currentCost: product.currentCost,
    };
  }

  async resolveBundle(businessId: BusinessId, bundleId: BundleId): Promise<CatalogCommerceBundleTarget | null> {
    const bundle = await this.repository.lockBundleForCommerce(businessId, bundleId);
    if (!bundle || bundle.status !== "ACTIVE" || bundle.archivedAt) return null;
    return {
      targetType: "BUNDLE",
      bundleId: bundle.id,
      businessId: bundle.businessId,
      name: bundle.name,
      sku: bundle.sku,
      currentRetailPrice: bundle.currentRetailPrice,
      currentTechnicianPrice: bundle.currentTechnicianPrice,
      currentCost: null,
      components: bundle.components,
    };
  }

  async resolvePrice(input: {
    readonly businessId: BusinessId;
    readonly target: PriceHistoryTarget;
    readonly tier: CatalogCommercePriceTier;
    readonly expectedDisplayedPrice?: Money | null;
  }): Promise<CatalogCommercePriceResolution | null> {
    const target = input.target.kind === "PRODUCT"
      ? await this.resolveProduct(input.businessId, input.target.id)
      : await this.resolveBundle(input.businessId, input.target.id);
    if (!target) return null;
    const currentPrice = input.tier === "RETAIL" ? target.currentRetailPrice : target.currentTechnicianPrice;
    const expected = input.expectedDisplayedPrice;
    return {
      tier: input.tier,
      currentPrice,
      configured: currentPrice !== null,
      matchesExpected: expected === undefined ? null : currentPrice === null ? expected === null : expected !== null && currentPrice.equals(expected),
    };
  }
}

export class CatalogCommandService {
  constructor(
    private readonly contexts: CatalogExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: CatalogRepositoryFactory,
  ) {}

  async createProduct(command: CreateProductCommand): Promise<ProductView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentCost !== undefined || command.currentRetailPrice !== undefined || command.currentTechnicianPrice !== undefined) {
      this.require(context, Capability.MANAGE_CATALOG_PRICING);
    }
    validateProductFields(command.sku, command.name, command.category);
    validateProductMoney(command.currentCost ?? null, command.currentRetailPrice ?? null, command.currentTechnicianPrice ?? null);
    return this.mutate(context, (repository) => repository.createProduct({
      ...command,
      name: command.name.trim(),
      category: command.category.trim(),
      currentCost: command.currentCost ?? null,
      currentRetailPrice: command.currentRetailPrice ?? null,
      currentTechnicianPrice: command.currentTechnicianPrice ?? null,
    }));
  }

  async updateProduct(command: UpdateProductCommand): Promise<ProductView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentCost !== undefined || command.currentRetailPrice !== undefined || command.currentTechnicianPrice !== undefined) {
      this.require(context, Capability.MANAGE_CATALOG_PRICING);
    }
    validateOptionalText(command.sku);
    validateOptionalText(command.name);
    validateOptionalText(command.category);
    validateStatus(command.status);
    if (command.currentCost !== undefined) validateMoney(command.currentCost);
    if (command.currentRetailPrice !== undefined) validateMoney(command.currentRetailPrice);
    if (command.currentTechnicianPrice !== undefined) validateMoney(command.currentTechnicianPrice);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockProduct(command.businessId, command.productId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      const nextCost = command.currentCost === undefined ? current.currentCost : command.currentCost;
      const nextRetailPrice = command.currentRetailPrice === undefined ? current.currentRetailPrice : command.currentRetailPrice;
      const nextTechnicianPrice = command.currentTechnicianPrice === undefined ? current.currentTechnicianPrice : command.currentTechnicianPrice;
      validateProductMoney(nextCost, nextRetailPrice, nextTechnicianPrice);
      return requireFound(await repository.updateProduct(command.productId, {
        ...command,
        name: command.name?.trim(),
        category: command.category?.trim(),
      }));
    });
  }

  async archiveProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView> {
    const context = await this.authorize(businessId, Capability.MANAGE_CATALOG);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockProduct(businessId, productId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      return requireFound(await repository.archiveProduct(productId));
    });
  }

  async createBundle(command: CreateBundleCommand): Promise<BundleView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentRetailPrice !== undefined || command.currentTechnicianPrice !== undefined) this.require(context, Capability.MANAGE_CATALOG_PRICING);
    validateRequiredText(command.sku);
    validateRequiredText(command.name);
    validateMoney(command.currentRetailPrice ?? null);
    validateMoney(command.currentTechnicianPrice ?? null);
    validateMoneyPair(command.currentRetailPrice ?? null, command.currentTechnicianPrice ?? null);
    validateComponents(command.components);
    return this.mutate(context, (repository) => repository.createBundle({
      ...command,
      name: command.name.trim(),
      currentRetailPrice: command.currentRetailPrice ?? null,
      currentTechnicianPrice: command.currentTechnicianPrice ?? null,
    }));
  }

  async updateBundle(command: UpdateBundleCommand): Promise<BundleView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentRetailPrice !== undefined || command.currentTechnicianPrice !== undefined) this.require(context, Capability.MANAGE_CATALOG_PRICING);
    validateOptionalText(command.sku);
    validateOptionalText(command.name);
    validateStatus(command.status);
    if (command.currentRetailPrice !== undefined) validateMoney(command.currentRetailPrice);
    if (command.currentTechnicianPrice !== undefined) validateMoney(command.currentTechnicianPrice);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockBundle(command.businessId, command.bundleId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      const nextRetailPrice = command.currentRetailPrice === undefined ? current.currentRetailPrice : command.currentRetailPrice;
      const nextTechnicianPrice = command.currentTechnicianPrice === undefined ? current.currentTechnicianPrice : command.currentTechnicianPrice;
      validateMoneyPair(nextRetailPrice, nextTechnicianPrice);
      return requireFound(await repository.updateBundle(command.bundleId, {
        ...command,
        name: command.name?.trim(),
      }));
    });
  }

  async replaceBundleComponents(
    businessId: BusinessId,
    bundleId: BundleId,
    components: readonly BundleComponentView[],
  ): Promise<BundleView> {
    const context = await this.authorize(businessId, Capability.MANAGE_CATALOG);
    validateComponents(components);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockBundle(businessId, bundleId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      await repository.replaceBundleComponents(bundleId, businessId, components);
      return requireFound(await repository.getBundle(businessId, bundleId));
    });
  }

  async archiveBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView> {
    const context = await this.authorize(businessId, Capability.MANAGE_CATALOG);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockBundle(businessId, bundleId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      return requireFound(await repository.archiveBundle(bundleId));
    });
  }

  private async authorize(businessId: BusinessId, capability: Capability): Promise<ExecutionContext> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new CatalogApplicationError("UNAUTHENTICATED");
    if (context.businessId !== businessId || !hasCapability(context.role, capability)) {
      throw new CatalogApplicationError("NOT_AUTHORIZED");
    }
    return context;
  }

  private require(context: ExecutionContext, capability: Capability): void {
    if (!hasCapability(context.role, capability)) throw new CatalogApplicationError("NOT_AUTHORIZED");
  }

  private async mutate<T>(context: ExecutionContext, work: (repository: CatalogRepository) => Promise<T>): Promise<T> {
    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        work(this.repositories.forTransaction(transaction)));
    } catch (error) {
      if (error instanceof CatalogApplicationError) throw error;
      if (error instanceof CatalogRepositoryError) throw new CatalogApplicationError(error.code);
      throw new CatalogApplicationError("PERSISTENCE_FAILED");
    }
  }
}

export class CatalogQueryService {
  constructor(
    private readonly contexts: CatalogExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: CatalogRepositoryFactory,
  ) {}

  listProducts(businessId: BusinessId): Promise<readonly ProductView[]> {
    return this.query(businessId, async (repository, role) => {
      const products = await repository.listProducts(businessId);
      return role === "CASHIER" ? products.map((product) => ({ ...product, currentCost: null })) : products;
    });
  }

  getProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null> {
    return this.query(businessId, async (repository, role) => {
      const product = await repository.getProduct(businessId, productId);
      return role === "CASHIER" && product ? { ...product, currentCost: null } : product;
    });
  }

  listBundles(businessId: BusinessId): Promise<readonly BundleView[]> {
    return this.query(businessId, (repository) => repository.listBundles(businessId));
  }

  getBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null> {
    return this.query(businessId, (repository) => repository.getBundle(businessId, bundleId));
  }

  priceHistory(businessId: BusinessId, target: PriceHistoryTarget): Promise<readonly CatalogPriceHistoryEntry[]> {
    return this.query(businessId, async (repository, role) => {
      const entries = await repository.listPriceHistory(businessId, target);
      return role === "CASHIER" ? entries.filter((entry) => entry.priceKind !== "PRODUCT_COST") : entries;
    });
  }

  private async query<T>(
    businessId: BusinessId,
    work: (repository: CatalogRepository, role: ExecutionContext["role"]) => Promise<T>,
  ): Promise<T> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new CatalogApplicationError("UNAUTHENTICATED");
    if (context.businessId !== businessId || !hasCapability(context.role, Capability.READ_CATALOG)) {
      throw new CatalogApplicationError("NOT_AUTHORIZED");
    }
    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        work(this.repositories.forTransaction(transaction), context.role));
    } catch (error) {
      if (error instanceof CatalogApplicationError) throw error;
      if (error instanceof CatalogRepositoryError) throw new CatalogApplicationError(error.code);
      throw new CatalogApplicationError("PERSISTENCE_FAILED");
    }
  }
}

function requireFound<T>(value: T | null): T {
  if (!value) throw new CatalogApplicationError("NOT_FOUND");
  return value;
}

function validateProductFields(sku: string, name: string, category: string): void {
  validateRequiredText(sku);
  validateRequiredText(name);
  validateRequiredText(category);
}

function validateOptionalText(value: string | undefined): void {
  if (value !== undefined) validateRequiredText(value);
}

function validateRequiredText(value: string): void {
  if (value.trim().length === 0) throw new CatalogApplicationError("VALIDATION_FAILED");
}

function validateStatus(status: CatalogItemStatus | undefined): void {
  if (status !== undefined && status !== "ACTIVE" && status !== "INACTIVE") {
    throw new CatalogApplicationError("VALIDATION_FAILED");
  }
}

function validateMoney(money: Money | null): void {
  if (!money) return;
  if (money.isNegative()) throw new CatalogApplicationError("VALIDATION_FAILED");
  try {
    requireV1OperatingCurrency(money);
  } catch {
    throw new CatalogApplicationError("VALIDATION_FAILED");
  }
}

function validateMoneyPair(left: Money | null, right: Money | null): void {
  if (left && right && left.currency !== right.currency) {
    throw new CatalogApplicationError("VALIDATION_FAILED");
  }
}

function validateProductMoney(cost: Money | null, retailPrice: Money | null, technicianPrice: Money | null): void {
  validateMoney(cost);
  validateMoney(retailPrice);
  validateMoney(technicianPrice);
  validateMoneyPair(cost, retailPrice);
  validateMoneyPair(cost, technicianPrice);
  validateMoneyPair(retailPrice, technicianPrice);
}

function validateComponents(components: readonly BundleComponentView[]): void {
  if (components.length === 0) throw new CatalogApplicationError("VALIDATION_FAILED");
  const products = new Set<ProductId>();
  for (const component of components) {
    if (component.requiredQuantity <= BigInt(0) || products.has(component.productId)) {
      throw new CatalogApplicationError("VALIDATION_FAILED");
    }
    products.add(component.productId);
  }
}
