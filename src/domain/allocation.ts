/**
 * Contract-defined payment allocation. Component-first: the payment is applied
 * across all due instalments (oldest first) for each component in the
 * agreement's allocation order, then any excess is treated per instruction.
 */
import { D, type Dec, dec } from "./money";
import type { AllocationComponent } from "./interest/types";

export interface DueInstalment {
  id: string;
  dueDate: string;
  principal: string; // outstanding principal due on this instalment
  interest: string;
  fees: string;
}

export interface AllocationInput {
  gross: string;
  tds: string;
  asOf: string;
  order: AllocationComponent[];
  penaltyOutstanding: string;
  /** All unpaid instalments (due and future), oldest first. */
  instalments: DueInstalment[];
  principalOutstanding: string;
  excessTreatment: "advance" | "prepay_principal" | "refund";
}

export interface AllocationLine {
  component: AllocationComponent | "overpayment";
  instalmentId: string | null;
  amount: string;
}

export interface AllocationResult {
  lines: AllocationLine[];
  totals: Record<AllocationComponent | "overpayment", string>;
  unallocated: string;
  warnings: string[];
}

export function allocatePayment(input: AllocationInput): AllocationResult {
  let remaining = dec(input.gross);
  const warnings: string[] = [];
  const lines: AllocationLine[] = [];
  const inst = input.instalments.map((i) => ({ ...i, p: dec(i.principal), it: dec(i.interest), f: dec(i.fees) }));
  let penalty = dec(input.penaltyOutstanding);
  let principalCap = dec(input.principalOutstanding);
  const take = (avail: Dec) => (remaining.lt(avail) ? remaining : avail);

  const applyComponent = (comp: AllocationComponent, pool: typeof inst) => {
    if (comp === "penalty") {
      const amt = take(penalty);
      if (amt.gt(0)) {
        lines.push({ component: "penalty", instalmentId: null, amount: amt.toFixed(2) });
        remaining = remaining.minus(amt);
        penalty = penalty.minus(amt);
      }
      return;
    }
    for (const i of pool) {
      if (remaining.lte(0)) return;
      const key = comp === "principal" ? "p" : comp === "interest" ? "it" : "f";
      let avail = i[key];
      if (comp === "principal") avail = avail.gt(principalCap) ? principalCap : avail;
      const amt = take(avail);
      if (amt.gt(0)) {
        lines.push({ component: comp, instalmentId: i.id, amount: amt.toFixed(2) });
        i[key] = i[key].minus(amt);
        remaining = remaining.minus(amt);
        if (comp === "principal") principalCap = principalCap.minus(amt);
      }
    }
  };

  const due = inst.filter((i) => i.dueDate <= input.asOf);
  const future = inst.filter((i) => i.dueDate > input.asOf);
  for (const comp of input.order) applyComponent(comp, due);

  if (remaining.gt(0)) {
    if (input.excessTreatment === "advance") {
      for (const i of future) {
        for (const comp of input.order) if (comp !== "penalty") applyComponent(comp, [i]);
      }
    } else if (input.excessTreatment === "prepay_principal") {
      applyComponent("principal", [...future].reverse());
    }
  }
  if (remaining.gt(0)) {
    lines.push({ component: "overpayment", instalmentId: null, amount: remaining.toFixed(2) });
    warnings.push(`Payment exceeds amounts due by ${remaining.toFixed(2)}; recorded as an overpayment recoverable.`);
    remaining = new D(0);
  }
  const totals = { fees: new D(0), penalty: new D(0), interest: new D(0), principal: new D(0), overpayment: new D(0) };
  for (const l of lines) totals[l.component] = totals[l.component].plus(l.amount);
  if (dec(input.tds).gt(totals.interest.plus(totals.penalty))) warnings.push("Tax withheld exceeds the interest and penalty allocated.");
  return {
    lines,
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v.toFixed(2)])) as AllocationResult["totals"],
    unallocated: remaining.toFixed(2),
    warnings,
  };
}
