import { Landmark, ShieldCheck } from "lucide-react";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <section className="relative hidden overflow-hidden border-r border-line-soft bg-ink-2 p-12 lg:flex lg:flex-col lg:justify-between">
        <div aria-hidden className="pointer-events-none absolute -right-24 -top-24 h-96 w-96 rounded-full bg-cyan/10 blur-3xl" />
        <div aria-hidden className="pointer-events-none absolute -bottom-32 left-10 h-80 w-80 rounded-full bg-gold/5 blur-3xl" />
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br from-cyan to-[#3b82f6] text-ink">
            <Landmark size={22} aria-hidden />
          </span>
          <div>
            <p className="text-lg font-bold">Investors Circle</p>
            <p className="text-xs text-subtle">Akshara Enterprises</p>
          </div>
        </div>
        <div className="relative max-w-lg">
          <p className="label text-cyan">Private lending administration</p>
          <h1 className="mt-3 text-4xl font-bold leading-tight tracking-tight">Every rupee traceable to an agreement, a calculation and a verified entry.</h1>
          <p className="mt-4 text-muted">
            Transparent, segregated access to funding agreements, contractual interest, repayments, statements and documents — for investors, coordinators and administrators.
          </p>
        </div>
        <p className="flex items-center gap-2 text-xs text-subtle">
          <ShieldCheck size={14} aria-hidden /> Invite-only access · MFA · Every action audited
        </p>
      </section>
      <section className="flex items-center justify-center p-6">
        <div className="w-full max-w-sm">{children}</div>
      </section>
    </main>
  );
}
