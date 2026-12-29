"use client";

import { createContext, useActionState, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { CheckCircle2, Loader2, XCircle, ShieldCheck } from "lucide-react";
import type { ActionState } from "@/server/action";

type Action = (prev: ActionState, fd: FormData) => Promise<ActionState>;
const Ctx = createContext<ActionState>({});

export function SubmitButton({ children, className = "btn-primary", pendingLabel = "Working…", name, value, disabled }: { children: ReactNode; className?: string; pendingLabel?: string; name?: string; value?: string; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending || disabled} name={name} value={value} aria-busy={pending}>
      {pending ? (
        <>
          <Loader2 size={16} className="animate-spin" aria-hidden /> {pendingLabel}
        </>
      ) : (
        children
      )}
    </button>
  );
}

function labelFor(form: HTMLFormElement, name: string): string {
  const el = form.querySelector<HTMLElement>(`[name="${CSS.escape(name)}"]`);
  return el?.getAttribute("data-label") ?? el?.closest("label")?.querySelector("[data-label-text]")?.textContent ?? name;
}

function displayValue(form: HTMLFormElement, name: string, value: string): string {
  const el = form.querySelector<HTMLElement>(`[name="${CSS.escape(name)}"]`);
  if (el instanceof HTMLSelectElement) return el.selectedOptions[0]?.textContent ?? value;
  if (el instanceof HTMLInputElement && el.type === "checkbox") return el.checked ? "Yes" : "No";
  return value;
}

/**
 * Form wired to a server action with inline errors, success state, unsaved-change
 * protection and an optional review step before sensitive submissions.
 */
export function ActionForm({
  action,
  children,
  submitLabel = "Save",
  review,
  reviewNote,
  className,
  resetOnSuccess,
  submitClassName,
  footer,
  guardUnsaved = true,
}: {
  action: Action;
  children: ReactNode;
  submitLabel?: string;
  review?: boolean;
  reviewNote?: string;
  className?: string;
  resetOnSuccess?: boolean;
  submitClassName?: string;
  footer?: ReactNode;
  guardUnsaved?: boolean;
}) {
  const [state, formAction] = useActionState(action, {});
  const ref = useRef<HTMLFormElement>(null);
  const [dirty, setDirty] = useState(false);
  const [reviewing, setReviewing] = useState<[string, string][] | null>(null);
  const confirmed = useRef(false);
  const router = useRouter();

  useEffect(() => {
    if (!state.at) return;
    if (state.ok) {
      setDirty(false);
      setReviewing(null);
      if (resetOnSuccess) ref.current?.reset();
      const redirect = state.data?.redirect;
      if (typeof redirect === "string") router.push(redirect);
      else router.refresh();
    } else {
      setReviewing(null);
    }
    confirmed.current = false;
  }, [state, resetOnSuccess, router]);

  useEffect(() => {
    if (!guardUnsaved || !dirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty, guardUnsaved]);

  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (!review || confirmed.current) return;
    e.preventDefault();
    const form = e.currentTarget;
    if (!form.reportValidity()) return;
    const fd = new FormData(form);
    const items: [string, string][] = [];
    for (const [k, v] of fd.entries()) {
      if (k.startsWith("_") || k.startsWith("$") || typeof v !== "string" || !v) continue;
      const el = form.querySelector<HTMLInputElement>(`[name="${CSS.escape(k)}"]`);
      if (el?.type === "hidden" && !el.hasAttribute("data-label")) continue;
      items.push([labelFor(form, k), displayValue(form, k, v)]);
    }
    setReviewing(items);
  };

  return (
    <Ctx.Provider value={state}>
      <form ref={ref} action={formAction} onSubmit={onSubmit} onChange={() => setDirty(true)} className={clsx("space-y-4", className)} noValidate={false}>
        {children}
        {state.error && (
          <div role="alert" className="flex gap-2 rounded-lg border border-rose/40 bg-rose/10 px-3 py-2 text-sm text-fg-2">
            <XCircle size={18} className="mt-0.5 shrink-0 text-rose" aria-hidden />
            <div>
              <p>{state.error}</p>
              {state.details && (
                <ul className="mt-1 list-disc pl-4 text-xs text-muted">
                  {state.details.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {state.ok && state.message && (
          <div role="status" className="flex gap-2 rounded-lg border border-emerald/40 bg-emerald/10 px-3 py-2 text-sm text-fg-2">
            <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald" aria-hidden />
            <div>
              <p>{state.message}</p>
              {typeof state.data?.secret === "string" && (
                <p className="mt-1 break-all rounded bg-ink-2 px-2 py-1 font-mono text-xs text-cyan">{state.data.secret}</p>
              )}
            </div>
          </div>
        )}
        {reviewing ? (
          <div className="rounded-xl border border-gold/40 bg-gold/5 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-fg">
              <ShieldCheck size={16} className="text-gold" aria-hidden /> Review before submitting
            </p>
            {reviewNote && <p className="mt-1 text-xs text-muted">{reviewNote}</p>}
            <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
              {reviewing.map(([k, v], i) => (
                <div key={i} className="flex justify-between gap-3 border-b border-line-soft py-1">
                  <dt className="text-muted">{k}</dt>
                  <dd className="text-right font-medium text-fg break-all">{v}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-4 flex gap-2">
              <ConfirmButton
                onConfirm={() => {
                  if (confirmed.current) return; // a submission is already in flight
                  confirmed.current = true;
                  ref.current?.requestSubmit();
                }}
              />
              <BackButton onClick={() => setReviewing(null)} />
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton className={submitClassName}>{review ? `Review & ${submitLabel.charAt(0).toLowerCase()}${submitLabel.slice(1)}` : submitLabel}</SubmitButton>
            {footer}
            {dirty && guardUnsaved && <span className="text-xs text-gold">Unsaved changes</span>}
          </div>
        )}
      </form>
    </Ctx.Provider>
  );
}

/** Confirm button for the review step: disabled while the action runs, so a slow save cannot be submitted twice. */
function ConfirmButton({ onConfirm }: { onConfirm: () => void }) {
  const { pending } = useFormStatus();
  return (
    <button type="button" className="btn-primary" disabled={pending} aria-busy={pending} onClick={onConfirm}>
      {pending ? (
        <>
          <Loader2 size={16} className="animate-spin" aria-hidden /> Submitting…
        </>
      ) : (
        "Confirm and submit"
      )}
    </button>
  );
}

function BackButton({ onClick }: { onClick: () => void }) {
  const { pending } = useFormStatus();
  return (
    <button type="button" className="btn-secondary" disabled={pending} onClick={onClick}>
      Back to edit
    </button>
  );
}

export function useFieldError(name: string) {
  return useContext(Ctx).fieldErrors?.[name];
}

type FieldProps = {
  label: string;
  name: string;
  type?: string;
  required?: boolean;
  defaultValue?: string | number | null;
  placeholder?: string;
  hint?: ReactNode;
  className?: string;
  min?: string | number;
  max?: string | number;
  step?: string;
  pattern?: string;
  inputMode?: "decimal" | "numeric" | "text" | "email" | "tel";
  autoComplete?: string;
  maxLength?: number;
  readOnly?: boolean;
};

export function Field({ label, name, type = "text", required, defaultValue, placeholder, hint, className, ...rest }: FieldProps) {
  const err = useFieldError(name);
  const id = `f-${name}`;
  return (
    <div className={clsx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="label">
        <span data-label-text>{label}</span>
        {required && <span className="text-rose"> *</span>}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        required={required}
        defaultValue={defaultValue ?? undefined}
        placeholder={placeholder}
        className="input"
        data-label={label}
        aria-invalid={err ? true : undefined}
        aria-describedby={err ? `${id}-err` : hint ? `${id}-hint` : undefined}
        {...rest}
      />
      {err ? (
        <p id={`${id}-err`} className="text-xs text-rose">
          {err}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function SelectField({ label, name, options, required, defaultValue, hint, className, onChange }: { label: string; name: string; options: { value: string; label: string }[]; required?: boolean; defaultValue?: string | null; hint?: ReactNode; className?: string; onChange?: (v: string) => void }) {
  const err = useFieldError(name);
  const id = `f-${name}`;
  return (
    <div className={clsx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="label">
        <span data-label-text>{label}</span>
        {required && <span className="text-rose"> *</span>}
      </label>
      <select id={id} name={name} required={required} defaultValue={defaultValue ?? ""} className="input" data-label={label} aria-invalid={err ? true : undefined} onChange={onChange ? (e) => onChange(e.target.value) : undefined}>
        {!required && <option value="">—</option>}
        {required && !defaultValue && (
          <option value="" disabled>
            Select…
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {err ? <p className="text-xs text-rose">{err}</p> : hint ? <p className="text-xs text-subtle">{hint}</p> : null}
    </div>
  );
}

export function TextArea({ label, name, required, defaultValue, rows = 3, hint, className, placeholder, maxLength }: { label: string; name: string; required?: boolean; defaultValue?: string | null; rows?: number; hint?: ReactNode; className?: string; placeholder?: string; maxLength?: number }) {
  const err = useFieldError(name);
  const id = `f-${name}`;
  return (
    <div className={clsx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="label">
        <span data-label-text>{label}</span>
        {required && <span className="text-rose"> *</span>}
      </label>
      <textarea id={id} name={name} required={required} defaultValue={defaultValue ?? undefined} rows={rows} className="input" data-label={label} placeholder={placeholder} maxLength={maxLength} aria-invalid={err ? true : undefined} />
      {err ? <p className="text-xs text-rose">{err}</p> : hint ? <p className="text-xs text-subtle">{hint}</p> : null}
    </div>
  );
}

export function Checkbox({ label, name, defaultChecked, hint }: { label: string; name: string; defaultChecked?: boolean; hint?: string }) {
  return (
    <label className="flex items-start gap-2 text-sm text-fg-2">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} value="on" className="mt-0.5 h-4 w-4 accent-[var(--color-cyan)]" data-label={label} />
      <span>
        <span data-label-text>{label}</span>
        {hint && <span className="block text-xs text-subtle">{hint}</span>}
      </span>
    </label>
  );
}

/** Small inline action (e.g. approve, revoke) with an optional confirmation prompt. */
export function InlineAction({ action, children, confirm, className = "btn-secondary", hidden }: { action: Action; children: ReactNode; confirm?: string; className?: string; hidden?: Record<string, string> }) {
  const [state, formAction] = useActionState(action, {});
  const router = useRouter();
  useEffect(() => {
    if (state.at && state.ok) router.refresh();
  }, [state, router]);
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
      className="inline-flex flex-col items-start gap-1"
    >
      {hidden && Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <SubmitButton className={className}>{children}</SubmitButton>
      {state.error && <span className="max-w-xs text-xs text-rose">{state.error}</span>}
      {state.ok && state.message && <span className="text-xs text-emerald">{state.message}</span>}
    </form>
  );
}
