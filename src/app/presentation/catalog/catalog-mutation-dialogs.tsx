"use client";

import { useActionState, useEffect, useId, useState } from "react";
import { Button, Dialog, Input, Label, Modal, ModalOverlay, TextField } from "react-aria-components";
import { Icon } from "../icons";
import type {
  CatalogItemListViewModel,
  CatalogMutationAction,
  CatalogMutationState,
} from "./catalog-view-model";

const initialState: CatalogMutationState = { status: "IDLE" };

function MutationMessage({ state }: { readonly state: CatalogMutationState }) {
  if (state.status === "IDLE") return null;
  return <p className={`form-message ${state.status === "ERROR" ? "is-error" : "is-success"}`} role={state.status === "ERROR" ? "alert" : "status"}>{state.message}</p>;
}

function DialogFrame({
  title,
  description,
  isOpen,
  onOpenChange,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: React.ReactNode;
}) {
  return (
    <ModalOverlay className="form-dialog-overlay" isDismissable isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal className="form-dialog-modal">
        <Dialog className="form-dialog" aria-label={title}>
          {({ close }) => (
            <>
              <header className="form-dialog-header">
                <div><p className="page-eyebrow">Catalog</p><h2>{title}</h2><p>{description}</p></div>
                <Button className="icon-button" aria-label={`Close ${title}`} onPress={close}><Icon name="x" /></Button>
              </header>
              {children}
            </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

function Field({
  name,
  label,
  required = false,
  placeholder,
  type = "text",
  defaultValue,
}: {
  readonly name: string;
  readonly label: string;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly type?: "text" | "number";
  readonly defaultValue?: string;
}) {
  return (
    <TextField className="form-field" name={name} type={type} isRequired={required}>
      <Label>{label}</Label>
      <Input defaultValue={defaultValue} placeholder={placeholder} min={type === "number" ? 0 : undefined} step={type === "number" ? "any" : undefined} />
    </TextField>
  );
}

function CreateProductDialogSession({
  action,
  onClose,
}: {
  readonly action: CatalogMutationAction;
  readonly onClose: () => void;
}) {
  const [state, formAction, isPending] = useActionState(action, initialState);
  useEffect(() => { if (state.status === "SUCCESS") onClose(); }, [onClose, state]);

  return (
    <DialogFrame title="Add product" description="Create a sellable Catalog identity. Inventory quantity is not created here." isOpen onOpenChange={(open) => { if (!open) onClose(); }}>
      <form className="catalog-form" action={formAction}>
        <div className="form-grid">
          <Field name="sku" label="SKU" required placeholder="AST-LMP-01" />
          <Field name="name" label="Product name" required placeholder="Aster Desk Lamp" />
          <Field name="category" label="Category" required placeholder="Lighting" />
          <input type="hidden" name="currency" value="PHP" />
          <Field name="cost" label="Current cost" type="number" placeholder="0.00" />
          <Field name="retailPrice" label="Retail price" type="number" placeholder="0.00" />
          <Field name="technicianPrice" label="Technician price" type="number" placeholder="Not configured" />
        </div>
        <p className="form-help">V1 Catalog prices use PHP. Leave Technician blank when it is not configured. Amounts use exact minor-unit precision; no rounding is applied.</p>
        <MutationMessage state={state} />
        <footer className="form-dialog-footer">
          <Button className="secondary-button" onPress={onClose}>Cancel</Button>
          <Button className="primary-button" type="submit" isPending={isPending}>Create product</Button>
        </footer>
      </form>
    </DialogFrame>
  );
}

export function CreateProductDialog({ action }: { readonly action: CatalogMutationAction }) {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <Button className="primary-button" onPress={() => setOpen(true)}><Icon name="plus" />Add product</Button>
      {isOpen ? <CreateProductDialogSession action={action} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function CreateBundleDialogSession({
  action,
  products,
  onClose,
}: {
  readonly action: CatalogMutationAction;
  readonly products: readonly CatalogItemListViewModel[];
  readonly onClose: () => void;
}) {
  const [rows, setRows] = useState([0]);
  const [state, formAction, isPending] = useActionState(action, initialState);
  const rowLabelId = useId();
  useEffect(() => { if (state.status === "SUCCESS") onClose(); }, [onClose, state]);

  return (
    <DialogFrame title="Create bundle" description="Define a virtual package from existing Products. No independent stock is created." isOpen onOpenChange={(open) => { if (!open) onClose(); }}>
      <form className="catalog-form" action={formAction}>
        <div className="form-grid">
          <Field name="sku" label="Bundle SKU" required placeholder="BND-FOCUS-01" />
          <Field name="name" label="Bundle name" required placeholder="Focused Desk Set" />
          <input type="hidden" name="currency" value="PHP" />
          <Field name="retailPrice" label="Retail price" type="number" placeholder="0.00" />
          <Field name="technicianPrice" label="Technician price" type="number" placeholder="Not configured" />
        </div>
        <fieldset className="component-fieldset" aria-labelledby={rowLabelId}>
          <legend id={rowLabelId}>Components</legend>
          <div className="component-heading"><span>Product definitions</span><Button className="text-button" onPress={() => setRows((current) => [...current, Math.max(...current) + 1])}>Add row</Button></div>
          {rows.map((row, index) => (
            <div className="component-row" key={row}>
              <label><span>Product {index + 1}</span><select name="componentProductId" required defaultValue=""><option value="" disabled>Select product</option>{products.map((product) => <option key={product.id} value={product.id}>{product.name} · {product.sku}</option>)}</select></label>
              <label><span>Quantity</span><input name="componentQuantity" type="number" inputMode="numeric" min="1" step="1" defaultValue="1" required /></label>
              {rows.length > 1 ? <Button className="icon-button" aria-label={`Remove component ${index + 1}`} onPress={() => setRows((current) => current.filter((value) => value !== row))}><Icon name="x" /></Button> : null}
            </div>
          ))}
        </fieldset>
        <p className="form-help">V1 Catalog prices use PHP. Leave Technician blank when it is not configured.</p>
        <MutationMessage state={state} />
        <footer className="form-dialog-footer">
          <Button className="secondary-button" onPress={onClose}>Cancel</Button>
          <Button className="primary-button" type="submit" isPending={isPending}>Create bundle</Button>
        </footer>
      </form>
    </DialogFrame>
  );
}

export function CreateBundleDialog({
  action,
  products,
}: {
  readonly action: CatalogMutationAction;
  readonly products: readonly CatalogItemListViewModel[];
}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <Button className="secondary-button" onPress={() => setOpen(true)} isDisabled={products.length === 0}><Icon name="bundle" />Create bundle</Button>
      {isOpen ? <CreateBundleDialogSession action={action} products={products} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function ArchiveCatalogDialog({
  item,
  action,
  onArchived,
}: {
  readonly item: CatalogItemListViewModel;
  readonly action: CatalogMutationAction;
  readonly onArchived: () => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const [state, formAction, isPending] = useActionState(action, initialState);
  useEffect(() => {
    if (state.status === "SUCCESS") {
      setOpen(false);
      onArchived();
    }
  }, [onArchived, state.status]);

  return (
    <>
      <Button className="archive-button" onPress={() => setOpen(true)}><Icon name="archive" />Archive {item.kind === "PRODUCT" ? "product" : "bundle"}</Button>
      <DialogFrame title={`Archive ${item.name}?`} description="Archive is terminal. The record remains in history and cannot be reactivated or edited." isOpen={isOpen} onOpenChange={setOpen}>
        <form className="catalog-form" action={formAction}>
          <input type="hidden" name="itemId" value={item.id} />
          <MutationMessage state={state} />
          <footer className="form-dialog-footer">
            <Button className="secondary-button" onPress={() => setOpen(false)}>Keep active</Button>
            <Button className="archive-button" type="submit" isPending={isPending}>Confirm archive</Button>
          </footer>
        </form>
      </DialogFrame>
    </>
  );
}

export function EditPricingDialog({
  item,
  action,
  onSaved,
}: {
  readonly item: CatalogItemListViewModel;
  readonly action: CatalogMutationAction;
  readonly onSaved: () => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const [state, formAction, isPending] = useActionState(action, initialState);
  useEffect(() => {
    if (state.status === "SUCCESS") {
      setOpen(false);
      onSaved();
    }
  }, [onSaved, state.status]);

  return (
    <>
      <Button className="secondary-button" onPress={() => setOpen(true)}>Edit pricing</Button>
      <DialogFrame title={`Edit ${item.name} pricing`} description="Retail and Technician are independent PHP prices. Leave Technician blank when it is not configured." isOpen={isOpen} onOpenChange={setOpen}>
        <form className="catalog-form" action={formAction}>
          <input type="hidden" name="itemId" value={item.id} />
          <input type="hidden" name="currency" value="PHP" />
          <div className="form-grid">
            {item.kind === "PRODUCT" ? <Field name="cost" label="Acquisition cost" type="number" defaultValue={item.acquisitionCostInput} placeholder="Not set" /> : null}
            <Field name="retailPrice" label="Retail price" type="number" defaultValue={item.retailPriceInput} placeholder="Not set" />
            <Field name="technicianPrice" label="Technician price" type="number" defaultValue={item.technicianPriceInput} placeholder="Not configured" />
          </div>
          <MutationMessage state={state} />
          <footer className="form-dialog-footer">
            <Button className="secondary-button" onPress={() => setOpen(false)}>Cancel</Button>
            <Button className="primary-button" type="submit" isPending={isPending}>Save pricing</Button>
          </footer>
        </form>
      </DialogFrame>
    </>
  );
}
