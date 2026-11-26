import { describe, expect, it } from "vitest";
import { validateFinanceSet } from "../../../lib/check/validate";
import { SageError } from "./client";
import { normalizeBankEntry, normalizeContact, normalizeInvoice, normalizeLedgerAccount, parseAmount } from "./normalize";
import type { SageBankAccount, SageInvoice, SageLedgerAccount } from "./raw/types";

// Trimmed from a live UK trial business (25 Nov 2026).
const software: SageLedgerAccount = {
  id: "49c8a1b2e8b711f18d7f02fff53c5077",
  displayed_as: "Computer & Software (7550)",
  updated_at: "2026-11-25T10:02:13Z",
  name: "Computer & Software",
  nominal_code: 7550,
  ledger_account_group: { id: "EXPENSE", displayed_as: "Expense" },
  ledger_account_type: { id: "OVERHEADS", displayed_as: "Overheads" },
};

const bank: SageBankAccount = {
  id: "657ba55361aa4995b85c466490cd5f1c",
  displayed_as: "Bank Account (1200)",
  ledger_account: { id: "73fe6788be9646dda1237afbb6aa1c65", displayed_as: "Bank Account (1200)" },
  balance: "0.0",
  currency: null,
};

const invoice = (over: Partial<SageInvoice> = {}): SageInvoice => ({
  id: "si1",
  updated_at: "2026-11-20T09:00:00Z",
  contact: { id: "c1" },
  invoice_number: "SI-1",
  date: "2026-10-03",
  due_date: "2026-11-02",
  status: { id: "UNPAID" },
  currency: { id: "GBP" },
  net_amount: "100.0",
  tax_amount: "20.0",
  total_amount: "120.0",
  outstanding_amount: "120.0",
  invoice_lines: [{ description: "Licence", ledger_account: { id: software.id }, net_amount: "100.0", tax_amount: "20.0", total_amount: "120.0" }],
  ...over,
});

describe("normalizeLedgerAccount", () => {
  it("maps a real Sage account, keeping the nominal code as Sage sends it", () => {
    expect(normalizeLedgerAccount(software)).toEqual({
      id: `sage:${software.id}`,
      source: "sage",
      sourceId: software.id,
      code: "7550",
      name: "Computer & Software",
      type: "expense",
      sourceUpdatedAt: "2026-11-25T10:02:13Z",
    });
  });

  it("reads Sage's CAPITAL group as equity", () => {
    expect(normalizeLedgerAccount({ ...software, ledger_account_group: { id: "CAPITAL" } }).type).toBe("equity");
  });

  it("refuses an unknown group instead of guessing", () => {
    expect(() => normalizeLedgerAccount({ ...software, ledger_account_group: { id: "MYSTERY" } })).toThrow(SageError);
  });

  it("leaves code absent when Sage has none", () => {
    expect("code" in normalizeLedgerAccount({ ...software, nominal_code: null })).toBe(false);
  });
});

describe("normalizeContact", () => {
  it("maps customers, suppliers and both", () => {
    const base = { id: "c1", name: "Acme" };
    expect(normalizeContact({ ...base, contact_types: [{ id: "CUSTOMER" }] })?.kind).toBe("customer");
    expect(normalizeContact({ ...base, contact_types: [{ id: "VENDOR" }] })?.kind).toBe("supplier");
    expect(normalizeContact({ ...base, contact_types: [{ id: "CUSTOMER" }, { id: "VENDOR" }] })?.kind).toBe("both");
  });

  it("leaves email absent when Sage has null or empty", () => {
    expect("email" in normalizeContact({ id: "c1", name: "A", contact_types: [{ id: "CUSTOMER" }], email: null })!).toBe(false);
    expect("email" in normalizeContact({ id: "c1", name: "A", contact_types: [{ id: "CUSTOMER" }], email: "  " })!).toBe(false);
  });

  it("skips a contact that is neither customer nor supplier", () => {
    expect(normalizeContact({ id: "c1", name: "A", contact_types: [] })).toBeNull();
  });
});

describe("normalizeInvoice", () => {
  it("keeps Sage's total and outstanding (VAT in) and line net (VAT out)", () => {
    const inv = normalizeInvoice(invoice(), "sales");
    expect(inv).toMatchObject({ id: "sage:si1", partyId: "sage:c1", status: "unpaid", currency: "GBP", total: 120, outstanding: 120, number: "SI-1", dueDate: "2026-11-02" });
    expect(inv.lines).toEqual([{ description: "Licence", accountId: `sage:${software.id}`, net: 100 }]);
  });

  it("leaves dueDate absent when Sage has none, so the brief can say 'not counted'", () => {
    expect("dueDate" in normalizeInvoice(invoice({ due_date: null }), "sales")).toBe(false);
    expect("dueDate" in normalizeInvoice(invoice({ due_date: "" }), "sales")).toBe(false);
  });

  it("does not recompute outstanding on a part-paid invoice", () => {
    const inv = normalizeInvoice(invoice({ status: { id: "PART_PAID" }, outstanding_amount: "45.5" }), "sales");
    expect(inv).toMatchObject({ status: "part_paid", outstanding: 45.5 });
  });

  it("maps DISPUTED by what Sage says is still owed", () => {
    expect(normalizeInvoice(invoice({ status: { id: "DISPUTED" } }), "sales").status).toBe("unpaid");
    expect(normalizeInvoice(invoice({ status: { id: "DISPUTED" }, outstanding_amount: "20.0" }), "sales").status).toBe("part_paid");
  });

  it("fails on a status it cannot read, and on an amount that is not a number", () => {
    expect(() => normalizeInvoice(invoice({ status: { id: "PRO_FORMA" } }), "sales")).toThrow(/PRO_FORMA/);
    expect(() => normalizeInvoice(invoice({ outstanding_amount: "N/A" }), "sales")).toThrow(/outstanding_amount/);
    expect(() => normalizeInvoice(invoice({ total_amount: null }), "sales")).toThrow(/total_amount/);
  });

  it("never invents a currency or a contact", () => {
    expect(() => normalizeInvoice(invoice({ currency: null }), "sales")).toThrow(/currency/);
    expect(() => normalizeInvoice(invoice({ contact: null }), "sales")).toThrow(/contact/);
  });

  it("uses the supplier's reference as the number on a purchase invoice", () => {
    expect(normalizeInvoice(invoice({ invoice_number: null, vendor_reference: "AWS-77" }), "purchase").number).toBe("AWS-77");
  });
});

describe("normalizeBankEntry", () => {
  it("signs a bank debit as money in and a credit as money out, in base currency", () => {
    const inn = normalizeBankEntry({ id: "le1", date: "2026-10-01", debit: "500.0", credit: "0.0", details: "Receipt" }, bank, "GBP");
    const out = normalizeBankEntry({ id: "le2", date: "2026-10-02", debit: "0.0", credit: "120.25", details: "Payment", contact: { id: "c1" } }, bank, "GBP");
    expect(inn).toMatchObject({ amount: 500, currency: "GBP", bankAccountId: `sage:${bank.ledger_account!.id}` });
    expect(out).toMatchObject({ amount: -120.25, partyId: "sage:c1" });
    expect("partyId" in inn).toBe(false);
  });

  it("refuses a foreign-currency bank account instead of labelling GBP entries as EUR", () => {
    const eur = { ...bank, currency: { id: "EUR" } };
    expect(() => normalizeBankEntry({ id: "le4", date: "2026-10-01", debit: "10.0", credit: "0.0", details: "x" }, eur, "GBP")).toThrow(/EUR.*not supported yet/);
    expect(normalizeBankEntry({ id: "le5", date: "2026-10-01", debit: "10.0", credit: "0.0", details: "x" }, { ...bank, currency: { id: "GBP" } }, "GBP").currency).toBe("GBP");
  });

  it("fails an entry with neither debit nor credit", () => {
    expect(() => normalizeBankEntry({ id: "le3", date: "2026-10-01", details: "?" }, bank, "GBP")).toThrow(/neither/);
  });
});

describe("parseAmount", () => {
  it("reads Sage's decimal strings and rejects anything else", () => {
    expect(parseAmount("-15.5", "x", "1", "f")).toBe(-15.5);
    expect(parseAmount(3, "x", "1", "f")).toBe(3);
    for (const v of ["", "1,000.00", "abc", null, undefined]) expect(() => parseAmount(v, "x", "1", "f")).toThrow(SageError);
  });
});

describe("the whole set passes the kit's validator", () => {
  it("has zero errors and zero warnings", () => {
    const accounts = [normalizeLedgerAccount(software), normalizeLedgerAccount({ ...software, id: bank.ledger_account!.id, name: "Bank Account", nominal_code: 1200, ledger_account_group: { id: "ASSET" } })];
    const parties = [normalizeContact({ id: "c1", name: "Acme", contact_types: [{ id: "CUSTOMER" }, { id: "VENDOR" }] })!];
    const invoices = [normalizeInvoice(invoice({ due_date: null }), "sales"), normalizeInvoice(invoice({ id: "pi1", status: { id: "PAID" }, outstanding_amount: "0.0" }), "purchase")];
    const bankTransactions = [normalizeBankEntry({ id: "le1", date: "2026-10-01", debit: "500.0", credit: "0.0", details: "Receipt", contact: { id: "c1" } }, bank, "GBP")];
    const result = validateFinanceSet({ accounts, parties, invoices, bankTransactions });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});
