import type { SVGProps } from "react";

export type IconName =
  | "activity"
  | "ai"
  | "analytics"
  | "archive"
  | "bell"
  | "box"
  | "bundle"
  | "check"
  | "chevron"
  | "collapse"
  | "dashboard"
  | "inventory"
  | "marketplace"
  | "menu"
  | "orders"
  | "plus"
  | "pos"
  | "products"
  | "returns"
  | "search"
  | "settings"
  | "sort"
  | "team"
  | "x";

const paths = {
  activity: <><path d="M4 12h3l2-5 4 10 2-5h5" /></>,
  ai: <><path d="m12 3 1.1 3.1L16 7.2l-2.9 1.1L12 12l-1.1-3.7L8 7.2l2.9-1.1L12 3Z" /><path d="m18 14 .7 2.1L21 17l-2.3.9L18 20l-.7-2.1L15 17l2.3-.9L18 14Z" /></>,
  analytics: <><path d="M5 20V10M12 20V4M19 20v-7" /><path d="M3 20h18" /></>,
  archive: <><path d="M4 7h16v13H4zM3 4h18v3H3z" /><path d="M9 11h6" /></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
  box: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></>,
  bundle: <><path d="m8 4 4 2.2L8 8.5 4 6.2 8 4ZM16 4l4 2.2-4 2.3-4-2.3L16 4ZM8 13l4 2.2L8 17.5l-4-2.3L8 13ZM16 13l4 2.2-4 2.3-4-2.3 4-2.2Z" /></>,
  check: <><path d="m5 12 4 4L19 6" /></>,
  chevron: <><path d="m9 18 6-6-6-6" /></>,
  collapse: <><path d="m14 18-6-6 6-6" /></>,
  dashboard: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>,
  inventory: <><path d="M4 7h16v13H4zM3 4h18v3H3z" /><path d="M9 11h6M12 11v5" /></>,
  marketplace: <><path d="M4 9h16l-1-5H5L4 9Z" /><path d="M5 9v11h14V9M9 20v-6h6v6" /><path d="M4 9c0 2 3 3 4 0 0 2 3 3 4 0 0 2 3 3 4 0 0 2 3 3 4 0" /></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16" /></>,
  orders: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  pos: <><path d="M4 7h16l-1-4H5L4 7ZM5 7v14h14V7M8 11h8M8 15h3" /></>,
  products: <><path d="m3 12 9-9 9 9-9 9-9-9Z" /><circle cx="12" cy="10" r="2" /></>,
  returns: <><path d="M7 7h10v10H7z" /><path d="m7 3-4 4 4 4M3 7h13" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19 12a7 7 0 0 0-.1-1l2-1.5-2-3.4-2.4 1A7 7 0 0 0 15 6l-.3-2.6h-4L10.5 6A7 7 0 0 0 9 7.1l-2.4-1-2 3.4 2 1.5a7 7 0 0 0 0 2l-2 1.5 2 3.4 2.4-1A7 7 0 0 0 10.5 18l.2 2.6h4L15 18a7 7 0 0 0 1.5-1.1l2.4 1 2-3.4-2-1.5c.1-.3.1-.7.1-1Z" /></>,
  sort: <><path d="m8 9 4-4 4 4M16 15l-4 4-4-4" /></>,
  team: <><circle cx="9" cy="8" r="3" /><circle cx="17" cy="9" r="2.5" /><path d="M3 20c0-4 2-6 6-6s6 2 6 6M15 15c4 0 6 1.7 6 5" /></>,
  x: <><path d="m6 6 12 12M18 6 6 18" /></>,
} satisfies Record<IconName, React.ReactNode>;

export function Icon({ name, ...props }: { readonly name: IconName } & SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      {paths[name]}
    </svg>
  );
}

