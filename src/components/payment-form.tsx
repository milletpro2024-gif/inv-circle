"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { ActionForm, Field, SelectField, TextArea } from "./forms";
import { formatMoney } from "@/domain/money";
import type { ActionState } from "@/server/action";

type Action = (prev: ActionState, fd: FormData) => Promise<ActionState>;

interface Preview {
  totals: Record<string, string>;
  warnings: string[];
  lines: { component: string; instalmentId: string | null; amount: string }[];
}

/** Repayment entry with a live, server-computed allocation preview. */
export function PaymentForm({ agreementId, currency, action, preview, today, uploadSlot }: { agreementId: string; currency: string; action: Action; preview: Action; today: string; uploadSlot?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pv, setPv] = useState<Preview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    const t = setTimeout(() => {
      const fd = new FormData(form);
      if (!fd.get("cashAmount")) return setPv(null);
      start(async () => {
        const r = await preview({}, fd);
        if (r.ok) {
          setPv((r.data?.preview as Preview) ?? null);
          setErr(null);
        } else setErr(r.error ?? "Preview unavailable");
      });
    }, 400);
    return () => clearTimeout(t);
  }, [tick, preview]);

  return (
    <ActionForm action={action} submitLabel="Submit payment" review reviewNote="The payment will be verified and posted by an authorised checker. Nothing is posted until then.">
      <input type="hidden" name="agreementId" value={agreementId} />
      <div ref={ref} onInput={() => setTick((x) => x + 1)} onChange={() => setTick((x) => x + 1)} className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Payment date" name="paymentDate" type="date" required defaultValue={today} max={today} />
        <Field label={`Cash paid (${currency})`} name="cashAmount" required inputMode="decimal" pattern="^\d+(\.\d{1,2})?$" hint="Actual amount transferred to the investor" />
        <Field label={`Tax withheld (${currency})`} name="tdsAmount" inputMode="decimal" pattern="^\d+(\.\d{1,2})?$" defaultValue="0" hint="TDS deducted on interest, if any" />
        <SelectField label="Method" name="method" required defaultValue="neft" options={[{ value: "neft", label: "NEFT" }, { value: "rtgs", label: "RTGS" }, { value: "imps", label: "IMPS" }, { value: "upi", label: "UPI" }, { value: "cheque", label: "Cheque" }, { value: "other", label: "Other" }]} />
        <Field label="UTR / reference" name="utr" required maxLength={60} />
        <SelectField label="If more than due" name="excessTreatment" required defaultValue="advance" options={[{ value: "advance", label: "Apply to next instalments" }, { value: "prepay_principal", label: "Prepay principal (reduce tenure)" }, { value: "refund", label: "Record as overpayment" }]} />
        <TextArea label="Notes / reason" name="notes" className="sm:col-span-2 lg:col-span-3" rows={2} />
        {uploadSlot}
      </div>
      <div className="rounded-xl border border-line-soft bg-ink-2 p-4 text-sm" aria-live="polite">
        <p className="label mb-2">Allocation preview {pending && "· updating…"}</p>
        {err && <p className="text-rose">{err}</p>}
        {!pv && !err && <p className="text-muted">Enter an amount to see how it will be allocated under the contract.</p>}
        {pv && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {(["fees", "penalty", "interest", "principal", "overpayment"] as const).map((k) => (
                <div key={k}>
                  <p className="text-[11px] uppercase text-subtle">{k}</p>
                  <p className="font-semibold tabular-nums">{formatMoney(pv.totals[k], currency)}</p>
                </div>
              ))}
            </div>
            {pv.warnings.map((w) => (
              <p key={w} className="mt-2 text-xs text-gold">
                {w}
              </p>
            ))}
          </>
        )}
      </div>
    </ActionForm>
  );
}
