"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import clsx from "clsx";
import {
  LayoutDashboard,
  Users,
  UserCog,
  FileText,
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  CheckSquare,
  BarChart3,
  FolderLock,
  MessagesSquare,
  ShieldCheck,
  Settings,
  ListTodo,
  HelpCircle,
  CalendarClock,
  Wallet,
  Percent,
  Receipt,
  FileSpreadsheet,
  UserCircle2,
  LifeBuoy,
  Bell,
  Search,
  Menu,
  X,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Landmark,
  Scale,
  Calculator,
} from "lucide-react";

const ICONS = {
  overview: LayoutDashboard,
  investors: Users,
  coordinators: UserCog,
  agreements: FileText,
  disbursements: ArrowDownToLine,
  repayments: ArrowUpFromLine,
  ledger: BookOpen,
  approvals: CheckSquare,
  reports: BarChart3,
  documents: FolderLock,
  communication: MessagesSquare,
  audit: ShieldCheck,
  settings: Settings,
  tasks: ListTodo,
  queries: HelpCircle,
  followups: CalendarClock,
  funding: Wallet,
  interest: Percent,
  receipts: Receipt,
  statements: FileSpreadsheet,
  coordinator: UserCircle2,
  support: LifeBuoy,
  profile: UserCircle2,
  reconciliation: Scale,
  simulator: Calculator,
} as const;
export type IconName = keyof typeof ICONS;

export interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  badge?: number;
}

export function Shell({
  nav,
  user,
  roleLabel,
  unread,
  searchAction,
  logout,
  profileHref,
  showNotifications = true,
  children,
}: {
  profileHref: string;
  showNotifications?: boolean;
  nav: NavItem[];
  user: { name: string; email: string };
  roleLabel: string;
  unread: number;
  searchAction?: string;
  logout: () => Promise<void>;
  children: React.ReactNode;
}) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    setCompact(localStorage.getItem("ic.nav.compact") === "1");
  }, []);
  useEffect(() => setOpen(false), [path]);
  const toggleCompact = () => {
    const v = !compact;
    setCompact(v);
    localStorage.setItem("ic.nav.compact", v ? "1" : "0");
  };

  const navList = (isCompact: boolean) => (
    <ul className="space-y-0.5">
      {nav.map((n) => {
        const Icon = ICONS[n.icon];
        const active = path === n.href || path.startsWith(n.href + "/");
        return (
          <li key={n.href}>
            <Link
              href={n.href}
              aria-current={active ? "page" : undefined}
              title={isCompact ? n.label : undefined}
              className={clsx(
                "group flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                active ? "bg-cyan/15 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg",
                isCompact && "justify-center px-2",
              )}
            >
              <Icon size={18} className={clsx("shrink-0", active ? "text-cyan" : "text-subtle group-hover:text-fg-2")} aria-hidden />
              {!isCompact && <span className="flex-1 truncate">{n.label}</span>}
              {!isCompact && !!n.badge && <span className="rounded-full bg-gold px-1.5 text-[11px] font-bold text-ink">{n.badge}</span>}
              {isCompact && !!n.badge && <span className="sr-only">({n.badge})</span>}
            </Link>
          </li>
        );
      })}
    </ul>
  );

  const brand = (isCompact: boolean) => (
    <Link href={nav[0]?.href ?? "/"} className={clsx("flex items-center gap-2.5 px-3 py-4", isCompact && "justify-center px-0")}>
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-cyan to-[#3b82f6] text-ink">
        <Landmark size={18} aria-hidden />
      </span>
      {!isCompact && (
        <span className="leading-tight">
          <span className="block text-sm font-bold tracking-tight text-fg">Investors Circle</span>
          <span className="block text-[11px] text-subtle">{roleLabel}</span>
        </span>
      )}
    </Link>
  );

  return (
    <div className="min-h-screen lg:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-cyan focus:px-3 focus:py-2 focus:text-ink">
        Skip to content
      </a>
      {/* desktop sidebar */}
      <aside className={clsx("no-print sticky top-0 hidden h-screen shrink-0 flex-col border-r border-line-soft bg-ink-2 lg:flex", compact ? "w-[68px]" : "w-60")} aria-label="Main navigation">
        {brand(compact)}
        <nav className="flex-1 overflow-y-auto px-2 pb-4">{navList(compact)}</nav>
        <button onClick={toggleCompact} className="btn-ghost m-2 justify-start" aria-label={compact ? "Expand navigation" : "Collapse navigation"}>
          {compact ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          {!compact && <span>Collapse</span>}
        </button>
      </aside>
      {/* mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <div className="absolute inset-0 bg-black/60" onClick={() => setOpen(false)} />
          <aside className="absolute inset-y-0 left-0 flex w-72 flex-col bg-ink-2 shadow-xl">
            <div className="flex items-center justify-between pr-2">
              {brand(false)}
              <button className="btn-ghost" onClick={() => setOpen(false)} aria-label="Close navigation">
                <X size={18} />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto px-2 pb-4">{navList(false)}</nav>
          </aside>
        </div>
      )}
      <div className="min-w-0 flex-1">
        <header className="no-print sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line-soft bg-ink/90 px-4 backdrop-blur lg:px-6">
          <button className="btn-ghost lg:hidden" onClick={() => setOpen(true)} aria-label="Open navigation">
            <Menu size={18} />
          </button>
          {searchAction ? (
            <form action={searchAction} method="get" role="search" className="relative max-w-md flex-1">
              <label htmlFor="global-search" className="sr-only">
                Search investors, agreements and payments
              </label>
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
              <input id="global-search" name="q" placeholder="Search investors, agreements, UTRs…" className="input h-9 pl-9" />
            </form>
          ) : (
            <div className="flex-1" />
          )}
          <div className="ml-auto flex items-center gap-1">
            {showNotifications && (
              <Link href="/notifications" className="btn-ghost relative" aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}>
                <Bell size={18} />
                {unread > 0 && <span className="absolute right-1.5 top-1 min-w-4 rounded-full bg-rose px-1 text-center text-[10px] font-bold leading-4 text-white">{unread > 99 ? "99+" : unread}</span>}
              </Link>
            )}
            <Link href={profileHref} className="hidden rounded-lg px-2 py-1 text-right hover:bg-surface-2 sm:block" title="Profile & security">
              <p className="text-sm font-semibold leading-tight">{user.name}</p>
              <p className="text-[11px] leading-tight text-subtle">{user.email}</p>
            </Link>
            <form action={logout}>
              <button className="btn-ghost" aria-label="Sign out" title="Sign out">
                <LogOut size={18} />
              </button>
            </form>
          </div>
        </header>
        <main id="main" className="mx-auto w-full max-w-[1400px] px-4 py-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
