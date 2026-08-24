import { Capability, hasCapability } from "../../organization";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { BusinessId } from "../../../shared/primitives/identifiers";
import { Money } from "../../../shared/primitives/money";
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
  readonly currentDefaultPrice: Money | null;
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
  readonly currentDefaultPrice: Money | null;
  readonly archivedAt: Date | null;
  readonly components: readonly BundleComponentView[];
}

export type CatalogPriceKind = "PRODUCT_COST" | "PRODUCT_DEFAULT_PRICE" | "BUNDLE_DEFAULT_PRICE";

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
  readonly currentDefaultPrice?: Money | null;
}

export interface UpdateProductCommand {
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly sku?: string;
  readonly name?: string;
  readonly category?: string;
  readonly status?: CatalogItemStatus;
  readonly currentCost?: Money | null;
  readonly currentDefaultPrice?: Money | null;
}

export interface CreateBundleCommand {
  readonly businessId: BusinessId;
  readonly sku: string;
  readonly name: string;
  readonly currentDefaultPrice?: Money | null;
  readonly components: readonly BundleComponentView[];
}

export interface UpdateBundleCommand {
  readonly businessId: BusinessId;
  readonly bundleId: BundleId;
  readonly sku?: string;
  readonly name?: string;
  readonly status?: CatalogItemStatus;
  readonly currentDefaultPrice?: Money | null;
}

export interface CatalogRepository {
  createProduct(input: Omit<CreateProductCommand, "currentCost" | "currentDefaultPrice"> & {
    readonly currentCost: Money | null;
    readonly currentDefaultPrice: Money | null;
  }): Promise<ProductView>;
  lockProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null>;
  updateProduct(productId: ProductId, changes: Omit<UpdateProductCommand, "businessId" | "productId">): Promise<ProductView | null>;
  archiveProduct(productId: ProductId): Promise<ProductView | null>;
  createBundle(input: Omit<CreateBundleCommand, "currentDefaultPrice"> & {
    readonly currentDefaultPrice: Money | null;
  }): Promise<BundleView>;
  lockBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null>;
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
  constructor(readonly code: CatalogRepositoryErrorCode) {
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

export class CatalogCommandService {
  constructor(
    private readonly contexts: CatalogExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly repositories: CatalogRepositoryFactory,
  ) {}

  async createProduct(command: CreateProductCommand): Promise<ProductView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentCost !== undefined || command.currentDefaultPrice !== undefined) {
      this.require(context, Capability.MANAGE_CATALOG_PRICING);
    }
    validateProductFields(command.sku, command.name, command.category);
    validateProductMoney(command.currentCost ?? null, command.currentDefaultPrice ?? null);
    return this.mutate(context, (repository) => repository.createProduct({
      ...command,
      name: command.name.trim(),
      category: command.category.trim(),
      currentCost: command.currentCost ?? null,
      currentDefaultPrice: command.currentDefaultPrice ?? null,
    }));
  }

  async updateProduct(command: UpdateProductCommand): Promise<ProductView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentCost !== undefined || command.currentDefaultPrice !== undefined) {
      this.require(context, Capability.MANAGE_CATALOG_PRICING);
    }
    validateOptionalText(command.sku);
    validateOptionalText(command.name);
    validateOptionalText(command.category);
    validateStatus(command.status);
    if (command.currentCost !== undefined) validateMoney(command.currentCost);
    if (command.currentDefaultPrice !== undefined) validateMoney(command.currentDefaultPrice);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockProduct(command.businessId, command.productId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
      const nextCost = command.currentCost === undefined ? current.currentCost : command.currentCost;
      const nextPrice = command.currentDefaultPrice === undefined ? current.currentDefaultPrice : command.currentDefaultPrice;
      validateProductMoney(nextCost, nextPrice);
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
    if (command.currentDefaultPrice !== undefined) this.require(context, Capability.MANAGE_CATALOG_PRICING);
    validateRequiredText(command.sku);
    validateRequiredText(command.name);
    validateMoney(command.currentDefaultPrice ?? null);
    validateComponents(command.components);
    return this.mutate(context, (repository) => repository.createBundle({
      ...command,
      name: command.name.trim(),
      currentDefaultPrice: command.currentDefaultPrice ?? null,
    }));
  }

  async updateBundle(command: UpdateBundleCommand): Promise<BundleView> {
    const context = await this.authorize(command.businessId, Capability.MANAGE_CATALOG);
    if (command.currentDefaultPrice !== undefined) this.require(context, Capability.MANAGE_CATALOG_PRICING);
    validateOptionalText(command.sku);
    validateOptionalText(command.name);
    validateStatus(command.status);
    validateMoney(command.currentDefaultPrice ?? null);
    return this.mutate(context, async (repository) => {
      const current = await repository.lockBundle(command.businessId, command.bundleId);
      if (!current) throw new CatalogApplicationError("NOT_FOUND");
      if (current.archivedAt) throw new CatalogApplicationError("INVALID_STATE");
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
    return this.query(businessId, (repository) => repository.listProducts(businessId));
  }

  getProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null> {
    return this.query(businessId, (repository) => repository.getProduct(businessId, productId));
  }

  listBundles(businessId: BusinessId): Promise<readonly BundleView[]> {
    return this.query(businessId, (repository) => repository.listBundles(businessId));
  }

  getBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null> {
    return this.query(businessId, (repository) => repository.getBundle(businessId, bundleId));
  }

  priceHistory(businessId: BusinessId, target: PriceHistoryTarget): Promise<readonly CatalogPriceHistoryEntry[]> {
    return this.query(businessId, (repository) => repository.listPriceHistory(businessId, target));
  }

  private async query<T>(businessId: BusinessId, work: (repository: CatalogRepository) => Promise<T>): Promise<T> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new CatalogApplicationError("UNAUTHENTICATED");
    if (context.businessId !== businessId || !hasCapability(context.role, Capability.READ_CATALOG)) {
      throw new CatalogApplicationError("NOT_AUTHORIZED");
    }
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
  if (money?.isNegative()) throw new CatalogApplicationError("VALIDATION_FAILED");
}

function validateProductMoney(cost: Money | null, price: Money | null): void {
  validateMoney(cost);
  validateMoney(price);
  if (cost && price && cost.currency !== price.currency) {
    throw new CatalogApplicationError("VALIDATION_FAILED");
  }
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
