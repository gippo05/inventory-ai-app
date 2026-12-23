"use client";

import { useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { Button, Dialog, Modal, ModalOverlay } from "react-aria-components";
import type { CatalogActorViewModel } from "./catalog/catalog-view-model";
import { Icon, type IconName } from "./icons";

type ShellRole = CatalogActorViewModel["roleLabel"];

interface NavigationItem {
  readonly label: string;
  readonly icon: IconName;
  readonly active?: boolean;
  readonly roles: readonly ShellRole[];
}

interface NavigationGroup {
  readonly label: string;
  readonly items: readonly NavigationItem[];
}

const everyone: readonly ShellRole[] = ["Owner", "Manager", "Cashier"];
const leaders: readonly ShellRole[] = ["Owner", "Manager"];

const navigation: readonly NavigationGroup[] = [
  { label: "Main", items: [{ label: "Dashboard", icon: "dashboard", roles: everyone }] },
  {
    label: "Commerce",
    items: [
      { label: "Orders", icon: "orders", roles: everyone },
      { label: "Returns", icon: "returns", roles: everyone },
      { label: "POS", icon: "pos", roles: everyone },
    ],
  },
  {
    label: "Catalog & stock",
    items: [
      { label: "Products", icon: "products", active: true, roles: everyone },
      { label: "Inventory", icon: "inventory", roles: everyone },
    ],
  },
  { label: "Channels", items: [{ label: "Marketplaces", icon: "marketplace", roles: leaders }] },
  {
    label: "Insights",
    items: [
      { label: "Analytics", icon: "analytics", roles: leaders },
      { label: "AI Insights", icon: "ai", roles: leaders },
    ],
  },
  {
    label: "Admin",
    items: [
      { label: "Team", icon: "team", roles: leaders },
      { label: "Settings", icon: "settings", roles: ["Owner"] },
    ],
  },
];

type ShellActivePath = "catalog" | "inventory" | "orders" | "pos" | "returns";

interface ShellSelection {
  readonly businessId: string;
  readonly locationId: string;
}

function scopedNavigationPath(label: string): string | undefined {
  if (label === "Inventory") return "/inventory";
  if (label === "Returns") return "/returns";
  if (label === "Orders") return "/orders";
  if (label === "POS") return "/pos";
  return undefined;
}

function navigationActivePath(label: string): ShellActivePath | undefined {
  if (label === "Products") return "catalog";
  if (label === "Inventory") return "inventory";
  if (label === "Orders") return "orders";
  if (label === "Returns") return "returns";
  if (label === "POS") return "pos";
  return undefined;
}

function scopedNavigationHref(label: string, selection?: ShellSelection): string | undefined {
  const path = scopedNavigationPath(label);
  if (path && selection) return `${path}?businessId=${encodeURIComponent(selection.businessId)}&locationId=${encodeURIComponent(selection.locationId)}`;
  return label === "Products" ? "/" : undefined;
}

function NavigationLink({ item, compact, selection, activePath }: {
  readonly item: NavigationItem;
  readonly compact: boolean;
  readonly selection?: ShellSelection;
  readonly activePath: ShellActivePath;
}) {
  const href = scopedNavigationHref(item.label, selection);
  const isActive = navigationActivePath(item.label) === activePath;
  const contents = <><Icon name={item.icon} /><span>{item.label}</span></>;
  const className = `navigation-link${isActive ? " is-active" : ""}`;
  return href ? (
    <Link className={className} href={href} aria-current={isActive ? "page" : undefined} title={compact ? item.label : undefined}>
      {contents}
    </Link>
  ) : (
    <a
      className={className}
      href={`#${item.label.toLowerCase().replaceAll(" ", "-")}`}
      aria-disabled="true"
      onClick={(event) => event.preventDefault()}
      title={compact ? item.label : undefined}
    >
      {contents}
    </a>
  );
}

function Navigation({
  role,
  compact = false,
  selection,
  activePath = "catalog",
}: {
  readonly role: ShellRole;
  readonly compact?: boolean;
  readonly selection?: ShellSelection;
  readonly activePath?: ShellActivePath;
}) {
  return (
    <nav className="shell-navigation" aria-label="Primary navigation">
      {navigation.map((group) => {
        const items = group.items.filter((item) => item.roles.includes(role));
        if (items.length === 0) return null;
        return (
          <div className="navigation-group" key={group.label}>
            <p className="navigation-label">{group.label}</p>
            {items.map((item) => (
              <NavigationLink key={item.label} item={item} compact={compact} selection={selection} activePath={activePath} />
            ))}
          </div>
        );
      })}
    </nav>
  );
}

function Brand({ compact = false }: { readonly compact?: boolean }) {
  return (
    <Link className="shell-brand" href="/" aria-label="Inventory and Commerce home">
      <span className="brand-mark" aria-hidden="true"><Icon name="box" /></span>
      <span className="brand-copy"><strong>Commerce</strong><span>Operations</span></span>
      {compact ? <span className="sr-only">Commerce Operations</span> : null}
    </Link>
  );
}

const sidebarCollapsedListeners = new Set<() => void>();
let sidebarCollapsedState = false;

export function subscribeSidebarCollapsed(listener: () => void): () => void {
  sidebarCollapsedListeners.add(listener);
  return () => {
    sidebarCollapsedListeners.delete(listener);
  };
}

export function getSidebarCollapsedSnapshot(): boolean {
  return sidebarCollapsedState;
}

export function getSidebarCollapsedServerSnapshot(): boolean {
  return false;
}

export function setSidebarCollapsedState(next: boolean): void {
  if (sidebarCollapsedState === next) return;
  sidebarCollapsedState = next;
  for (const listener of sidebarCollapsedListeners) listener();
}

export function toggleSidebarCollapsedState(): void {
  setSidebarCollapsedState(!sidebarCollapsedState);
}

export function AppShell({
  actor,
  businessName,
  selection,
  activePath = "catalog",
  children,
}: {
  readonly actor: CatalogActorViewModel;
  readonly businessName: string;
  readonly selection?: { readonly businessId: string; readonly locationId: string };
  readonly activePath?: "catalog" | "inventory" | "orders" | "pos" | "returns";
  readonly children: ReactNode;
}) {
  const collapsed = useSyncExternalStore(subscribeSidebarCollapsed, getSidebarCollapsedSnapshot, getSidebarCollapsedServerSnapshot);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);

  return (
    <div className={`app-shell${collapsed ? " is-collapsed" : ""}`}>
      <aside className="desktop-sidebar">
        <Brand compact={collapsed} />
        <Navigation role={actor.roleLabel} compact={collapsed} selection={selection} activePath={activePath} />
        <Button
          className="collapse-button"
          onPress={toggleSidebarCollapsedState}
          aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          aria-pressed={collapsed}
        >
          <Icon name={collapsed ? "chevron" : "collapse"} />
          <span>{collapsed ? "Expand" : "Collapse"}</span>
        </Button>
      </aside>

      <div className="shell-main">
        <header className="topbar">
          <ModalOverlay className="mobile-nav-overlay" isDismissable isOpen={mobileNavigationOpen} onOpenChange={setMobileNavigationOpen}>
            <Modal className="mobile-nav-modal">
              <Dialog aria-label="Application navigation" className="mobile-nav-dialog">
                {({ close }) => (
                  <>
                    <div className="mobile-nav-heading">
                      <Brand />
                      <Button className="icon-button" aria-label="Close navigation" onPress={() => { close(); setMobileNavigationOpen(false); }}><Icon name="x" /></Button>
                    </div>
                    <Navigation role={actor.roleLabel} selection={selection} activePath={activePath} />
                  </>
                )}
              </Dialog>
            </Modal>
          </ModalOverlay>
          <Button className="mobile-menu-button" aria-label="Open navigation" onPress={() => setMobileNavigationOpen(true)}>
            <Icon name="menu" />
          </Button>
          <div className="global-search is-unavailable" aria-label="Global search is not available in this workspace">
            <Icon name="search" />
            <span>{activePath === "pos" ? "Use POS search below" : activePath === "returns" ? "Use Return filters below" : activePath === "orders" ? "Use Order filters below" : "Use Catalog search below"}</span>
          </div>
          <div className="topbar-context">
            <span className="business-context">{businessName}</span>
            <Button className="profile-button" aria-label={`${actor.displayName}, ${actor.roleLabel}`}>
              <span className="avatar">{actor.initials}</span>
              <span className="profile-copy"><strong>{actor.displayName}</strong><span>{actor.roleLabel}</span></span>
              <Icon name="chevron" />
            </Button>
          </div>
        </header>
        <main className="content-canvas">{children}</main>
      </div>
    </div>
  );
}
