import { describe, expect, it } from "vitest";
import zlib from "node:zlib";
import { allocatePayment } from "@/domain/allocation";
import { toCsv, toPdf, toXlsx } from "@/server/exporters";
import { decryptField, encryptField, hashPassword, passwordPolicyErrors, signToken, totpCode, verifyPassword, verifyToken, verifyTotp, generateTotpSecret } from "@/server/crypto";
import { validateStatementRows } from "@/server/reconciliation";
import { redact } from "@/server/audit";
import { generateSchedule, accrueActual, validateTerms, type AgreementTerms } from "@/domain/interest";
import { dec, sum } from "@/domain/money";
import { addMonths, addDays } from "@/domain/dates";

describe("payment allocation", () => {
  const inst = [
    { id: "i1", dueDate: "2026-01-31", principal: "8000.00", interest: "1000.00", fees: "0" },
    { id: "i2", dueDate: "2026-02-28", principal: "8100.00", interest: "900.00", fees: "0" },
    { id: "i3", dueDate: "2026-03-31", principal: "8200.00", interest: "800.00", fees: "0" },
  ];
  const base = { tds: "0", asOf: "2026-03-01", order: ["fees", "penalty", "interest", "principal"] as const, penaltyOutstanding: "50", instalments: inst, principalOutstanding: "24300.00", excessTreatment: "advance" as const };

  it("applies component-first across due instalments, oldest first", () => {
    const r = allocatePayment({ ...base, order: [...base.order], gross: "12000" });
    expect(r.totals).toMatchObject({ penalty: "50.00", interest: "1900.00", principal: "10050.00", overpayment: "0.00" });
    expect(r.lines.filter((l) => l.component === "principal").map((l) => [l.instalmentId, l.amount])).toEqual([["i1", "8000.00"], ["i2", "2050.00"]]);
  });

  it("multiple partial payments against one instalment", () => {
    const r = allocatePayment({ ...base, order: [...base.order], penaltyOutstanding: "0", gross: "500" });
    expect(r.lines).toEqual([{ component: "interest", instalmentId: "i1", amount: "500.00" }]);
  });

  it("advance payments flow to future instalments; refunds become overpayments", () => {
    const adv = allocatePayment({ ...base, order: [...base.order], penaltyOutstanding: "0", gross: "20000" });
    expect(adv.lines.some((l) => l.instalmentId === "i3")).toBe(true);
    const all = allocatePayment({ ...base, order: [...base.order], penaltyOutstanding: "0", gross: "30000", excessTreatment: "refund" });
    // due by 01/03: instalments 1–2 = 18,000; with "refund" the excess is not applied to future instalments
    expect(all.totals.overpayment).toBe("12000.00");
    expect(all.warnings[0]).toMatch(/overpayment/);
  });

  it("prepay principal reduces the last instalments first", () => {
    const r = allocatePayment({ ...base, order: [...base.order], penaltyOutstanding: "0", gross: "19000", excessTreatment: "prepay_principal" });
    const pre = r.lines.filter((l) => l.instalmentId === "i3");
    expect(pre[0]).toMatchObject({ component: "principal", amount: "1000.00" });
  });

  it("never allocates more than the gross amount and warns on excessive TDS", () => {
    const r = allocatePayment({ ...base, order: [...base.order], gross: "777.77", tds: "1000" });
    expect(sum(r.lines.map((l) => l.amount)).toFixed(2)).toBe("777.77");
    expect(r.warnings.join(" ")).toMatch(/Tax withheld/);
  });
});

describe("exporters", () => {
  const cols = [
    { key: "a", label: "Name" },
    { key: "b", label: "Amount", numeric: true },
  ];
  it("CSV escapes quotes and neutralises formula injection", () => {
    const csv = toCsv(cols, [{ a: '=HYPERLINK("x")', b: "-12.50" }, { a: 'Say "hi", ok', b: "1" }]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain("-12.50");
    expect(csv).toContain('"Say ""hi"", ok"');
  });
  it("XLSX is a valid zip with a worksheet containing numbers and inline strings", () => {
    const buf = toXlsx("Test", cols, [{ a: "Alpha & Co", b: "1234.5" }]);
    expect(buf.subarray(0, 2).toString()).toBe("PK");
    const idx = buf.indexOf("xl/worksheets/sheet1.xml");
    expect(idx).toBeGreaterThan(0);
    // locate the local header for the sheet and inflate it
    let off = 0;
    let sheet = "";
    while (off < buf.length && buf.readUInt32LE(off) === 0x04034b50) {
      const nameLen = buf.readUInt16LE(off + 26);
      const compSize = buf.readUInt32LE(off + 18);
      const name = buf.subarray(off + 30, off + 30 + nameLen).toString();
      const data = buf.subarray(off + 30 + nameLen, off + 30 + nameLen + compSize);
      if (name === "xl/worksheets/sheet1.xml") sheet = zlib.inflateRawSync(data).toString();
      off += 30 + nameLen + compSize;
    }
    expect(sheet).toContain("Alpha &amp; Co");
    expect(sheet).toContain("<v>1234.5</v>");
  });
  it("PDF has a valid header, xref and page count", () => {
    const pdf = toPdf({ title: "Statement ₹", columns: cols.map((c) => ({ ...c, width: 100 })), rows: Array.from({ length: 120 }, (_, i) => ({ a: `Row ${i} (x)`, b: "1.00" })), summary: [["Total", "120.00"]] });
    const s = pdf.toString("latin1");
    expect(s.startsWith("%PDF-1.4")).toBe(true);
    expect(s).toMatch(/\/Count [3-9]/);
    expect(s).toContain("startxref");
    expect(s).toContain("INR ");
  });
});

describe("crypto & identity primitives", () => {
  it("scrypt hashes verify and reject", async () => {
    const h = await hashPassword("Correct-Horse-9!");
    expect(await verifyPassword("Correct-Horse-9!", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
  it("password policy", () => {
    expect(passwordPolicyErrors("short")).not.toHaveLength(0);
    expect(passwordPolicyErrors("Long-Enough-Pass1")).toHaveLength(0);
  });
  it("AES-GCM field encryption round-trips and is non-deterministic", () => {
    const a = encryptField("501000123456")!;
    const b = encryptField("501000123456")!;
    expect(a).not.toBe(b);
    expect(decryptField(a)).toBe("501000123456");
    expect(() => decryptField(a.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).toThrow();
  });
  it("TOTP matches RFC 6238 test vector and verifies within window", () => {
    // RFC 6238 SHA-1 secret "12345678901234567890" at T=59s → 94287082 (8 digits) → last 6 = 287082
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(totpCode(secret, 59_000)).toBe("287082");
    const s = generateTotpSecret();
    expect(verifyTotp(s, totpCode(s))).toBe(true);
    expect(verifyTotp(s, "000000")).toBe(totpCode(s) === "000000");
  });
  it("signed tokens expire and resist tampering", () => {
    const t = signToken({ k: "a" }, 60, "storage");
    expect(verifyToken<{ k: string }>(t, "storage")?.k).toBe("a");
    expect(verifyToken(t, "other")).toBeNull();
    expect(verifyToken(t.slice(0, -2) + "xx", "storage")).toBeNull();
    expect(verifyToken(signToken({ k: "a" }, -1, "storage"), "storage")).toBeNull();
  });
  it("audit redaction hides secrets but keeps masked tails", () => {
    expect(redact({ password: "x", bankAccountEnc: "enc", bankAccountLast4: "1234", nested: { mfaSecret: "y" } })).toEqual({ password: "[redacted]", bankAccountEnc: "[redacted]", bankAccountLast4: "1234", nested: { mfaSecret: "[redacted]" } });
  });
});

describe("bank statement row validation", () => {
  it("accepts valid rows and rejects bad ones individually", () => {
    const { rows, rejected } = validateStatementRows(
      ["Date,Narration,UTR,Withdrawal,Deposit", "01/04/2026,NEFT,UTR1,\"1,000.50\",", "2026-04-02,Receipt,UTR2,,2500", "31/02/2026,Bad date,UTR3,10,", "2026-04-03,Both,UTR4,10,20", "2026-04-04,None,UTR5,,"].join("\n"),
    );
    expect(rows.map((r) => [r.direction, r.amount, r.reference])).toEqual([["debit", "1000.50", "UTR1"], ["credit", "2500.00", "UTR2"]]);
    expect(rejected.map((r) => r.rowNo)).toEqual([4, 5, 6]);
  });
});

describe("property-style invariants (seeded random terms)", () => {
  let seed = 20261229;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];

  it("schedules repay exactly the principal, never go negative, and totals add up", () => {
    for (let k = 0; k < 150; k++) {
      const start = addDays("2025-01-01", Math.floor(rnd() * 700));
      const months = 3 + Math.floor(rnd() * 58);
      const principal = (10000 + Math.floor(rnd() * 5_000_000)).toString() + "." + String(Math.floor(rnd() * 100)).padStart(2, "0");
      const t: AgreementTerms = {
        currency: "INR",
        principal,
        startDate: start,
        maturityDate: addMonths(start, months),
        interest: {
          basis: pick(["simple", "reducing_balance", "flat"] as const),
          dayCount: pick(["ACT_365F", "ACT_360", "ACT_ACT_ISDA", "30_360_US", "30E_360"] as const),
          regime: { kind: "fixed", rate: (rnd() * 0.25).toFixed(4) },
          compounding: "none",
          accrual: "daily",
          interestPayment: "periodic",
        },
        repayment: { pattern: pick(["emi", "equal_principal", "interest_only", "bullet"] as const), frequency: pick(["monthly", "quarterly", "half_yearly"] as const), businessDay: pick(["none", "following", "modified_following"] as const), endOfMonth: rnd() > 0.5, allocationOrder: ["fees", "penalty", "interest", "principal"] },
      };
      if (t.interest.basis === "flat" && t.repayment.pattern !== "emi") t.interest.basis = "simple";
      if (!validateTerms(t).ok) continue;
      const s = generateSchedule(t, { trusted: true });
      expect(s.totals.principal).toBe(dec(principal).toFixed(2));
      expect(s.instalments.every((i) => dec(i.principalDue).gte(0) && dec(i.interestDue).gte(0) && dec(i.closingPrincipal).gte(0))).toBe(true);
      expect(s.instalments.at(-1)!.closingPrincipal).toBe("0.00");
      expect(sum(s.instalments.map((i) => i.totalDue)).toFixed(2)).toBe(s.totals.total);
      for (let j = 1; j < s.instalments.length; j++) expect(s.instalments[j].dueDate >= s.instalments[j - 1].dueDate).toBe(true);
    }
  });

  it("accrual over any partition equals the accrual over the whole (no gaps or duplicates)", () => {
    for (let k = 0; k < 40; k++) {
      const t: AgreementTerms = { currency: "INR", principal: "1000000", startDate: "2026-01-01", maturityDate: "2028-01-01", interest: { basis: "reducing_balance", dayCount: pick(["ACT_365F", "ACT_ACT_ISDA", "30E_360"] as const), regime: { kind: "fixed", rate: "0.1175" }, compounding: "none", accrual: "daily", interestPayment: "periodic" }, repayment: { pattern: "bullet", frequency: "monthly", businessDay: "none", endOfMonth: false, allocationOrder: ["fees", "penalty", "interest", "principal"] } };
      const ev = [{ date: "2026-01-01", kind: "disbursement" as const, delta: "1000000" }, { date: addDays("2026-01-01", 30 + Math.floor(rnd() * 300)), kind: "repayment" as const, delta: "-250000" }];
      const end = addDays("2026-01-01", 400);
      const whole = dec(accrueActual(t, ev, "2026-01-01", end).amount);
      const cuts = Array.from({ length: 6 }, () => addDays("2026-01-01", 1 + Math.floor(rnd() * 398))).sort();
      let parts = dec(0);
      let from = "2026-01-01";
      for (const c of [...new Set(cuts), end]) {
        if (c <= from) continue;
        parts = parts.plus(accrueActual(t, ev, from, c).amount);
        from = c;
      }
      expect(parts.minus(whole).abs().lt("0.0000001")).toBe(true);
    }
  });
});
