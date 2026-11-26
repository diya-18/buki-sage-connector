/**
 * Sage to canonical. Pure: raw records in, canonical records out, no I/O. The
 * only file that knows both shapes.
 *
 * The rule: a field Sage did not supply is left ABSENT, never defaulted. A
 * required field Sage did not supply, or a value this file cannot read (an
 * unknown status, an amount that is not a number), throws a SageError naming
 * the record, and the sync keeps the previous snapshot. Guessing would put a
 * wrong number in front of a founder as if it were fact.
 */

import type { BankTransaction, Invoice, InvoiceLine, LedgerAccount, Party } from "../types";
import { SageError } from "./client";
import type { SageAmount, SageBankAccount, SageContact, SageInvoice, SageLedgerAccount, SageLedgerEntry } from "./raw/types";

const SOURCE = "sage" as const;

export const canonicalId = (sageId: string): string => `${SOURCE}:${sageId}`;

const bad = (what: string, id: string, why: string) => new SageError("shape", `Sage ${what} ${id}: ${why}`);

/** A non-empty string, or undefined. "" and null are absence, not values. */
function present(v: string | null | undefined): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** Sage's decimal strings ("120.0", "-15.5") or numbers. Anything else is an error, not a 0. */
export function parseAmount(v: SageAmount, what: string, id: string, field: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  throw bad(what, id, `${field} is ${JSON.stringify(v)}, not an amount`);
}

function isoDate(v: string | null | undefined, what: string, id: string, field: string): string | undefined {
  const s = present(v);
  if (s === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad(what, id, `${field} is ${JSON.stringify(v)}, not YYYY-MM-DD`);
  return s;
}

/** Cents, so 0.1 + 0.2 sums never print as 0.30000000000000004. */
const cents = (n: number): number => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Ledger accounts
// ---------------------------------------------------------------------------

/** Sage's five ledger account groups. Sage says CAPITAL where Buki says equity. */
const ACCOUNT_GROUP: Record<string, LedgerAccount["type"]> = {
  ASSET: "asset",
  LIABILITY: "liability",
  CAPITAL: "equity",
  INCOME: "income",
  EXPENSE: "expense",
};

export function normalizeLedgerAccount(raw: SageLedgerAccount): LedgerAccount {
  const name = present(raw.name) ?? present(raw.displayed_as);
  if (!name) throw bad("ledger account", raw.id, "has no name");
  const group = raw.ledger_account_group?.id;
  const type = group ? ACCOUNT_GROUP[group] : undefined;
  if (!type) throw bad("ledger account", raw.id, `group ${JSON.stringify(group)} is not one of ${Object.keys(ACCOUNT_GROUP).join(", ")}`);
  const account: LedgerAccount = { id: canonicalId(raw.id), source: SOURCE, sourceId: raw.id, name, type };
  // Sage returns the nominal code as a number (30 for "0030"). Kept as Sage sends it.
  if (raw.nominal_code !== null && raw.nominal_code !== undefined && String(raw.nominal_code).trim() !== "") {
    account.code = String(raw.nominal_code).trim();
  }
  const updated = present(raw.updated_at);
  if (updated) account.sourceUpdatedAt = updated;
  return account;
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

/**
 * A contact that is a customer, a supplier or both. Sage contacts of any other
 * type are not parties to an invoice, so they return null and are left out.
 */
export function normalizeContact(raw: SageContact): Party | null {
  const types = new Set((raw.contact_types ?? []).map((t) => t?.id));
  const customer = types.has("CUSTOMER");
  const supplier = types.has("VENDOR") || types.has("SUPPLIER");
  if (!customer && !supplier) return null;
  const name = present(raw.name) ?? present(raw.displayed_as);
  if (!name) throw bad("contact", raw.id, "has no name");
  const party: Party = {
    id: canonicalId(raw.id),
    source: SOURCE,
    sourceId: raw.id,
    name,
    kind: customer && supplier ? "both" : customer ? "customer" : "supplier",
  };
  const email = present(raw.email);
  if (email) party.email = email;
  const updated = present(raw.updated_at);
  if (updated) party.sourceUpdatedAt = updated;
  return party;
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

const STATUS: Record<string, Invoice["status"]> = {
  DRAFT: "draft",
  UNPAID: "unpaid",
  PART_PAID: "part_paid",
  PAID: "paid",
  VOID: "void",
};

/**
 * Sage's status, mapped. DISPUTED has no Buki word: a disputed invoice is
 * still owed in Sage's books, so it maps on what Sage says is outstanding
 * (all of it: unpaid; some: part_paid; none: paid). Quote-only statuses
 * (PRO_FORMA, ACCEPTED, ...) and anything new are errors, not guesses.
 */
function mapStatus(raw: SageInvoice, total: number, outstanding: number, what: string): Invoice["status"] {
  const id = raw.status?.id;
  if (id && STATUS[id]) return STATUS[id];
  if (id === "DISPUTED") return outstanding <= 0 ? "paid" : outstanding < total ? "part_paid" : "unpaid";
  throw bad(what, raw.id, `status ${JSON.stringify(id)} is not one Buki can read`);
}

function normalizeLine(line: SageInvoiceLine, index: number, what: string, invoiceId: string): InvoiceLine {
  const where = `line ${index + 1}`;
  const accountId = line.ledger_account?.id;
  if (!accountId) throw bad(what, invoiceId, `${where} has no ledger account`);
  const description = present(line.description) ?? present(line.displayed_as);
  if (!description) throw bad(what, invoiceId, `${where} has no description`);
  return { description, accountId: canonicalId(accountId), net: parseAmount(line.net_amount, what, invoiceId, `${where} net_amount`) };
}

type SageInvoiceLine = NonNullable<SageInvoice["invoice_lines"]>[number];

export function normalizeInvoice(raw: SageInvoice, kind: Invoice["kind"]): Invoice {
  const what = `${kind} invoice`;
  const partyId = raw.contact?.id;
  if (!partyId) throw bad(what, raw.id, "has no contact");
  const date = isoDate(raw.date, what, raw.id, "date");
  if (!date) throw bad(what, raw.id, "has no date");
  const currency = present(raw.currency?.id);
  if (!currency || !/^[A-Z]{3}$/.test(currency)) throw bad(what, raw.id, `currency ${JSON.stringify(raw.currency?.id)} is not an ISO code`);
  // Sage's own figures, VAT included, never recomputed from payments or credits.
  const total = parseAmount(raw.total_amount, what, raw.id, "total_amount");
  const outstanding = parseAmount(raw.outstanding_amount, what, raw.id, "outstanding_amount");
  const status = mapStatus(raw, total, outstanding, what);
  const lines = (raw.invoice_lines ?? []).map((l, i) => normalizeLine(l, i, what, raw.id));

  const invoice: Invoice = {
    id: canonicalId(raw.id),
    source: SOURCE,
    sourceId: raw.id,
    kind,
    partyId: canonicalId(partyId),
    date,
    status,
    currency,
    total,
    outstanding,
    lines,
  };
  const number = present(raw.invoice_number) ?? (kind === "purchase" ? present(raw.vendor_reference) : undefined);
  if (number) invoice.number = number;
  const due = isoDate(raw.due_date, what, raw.id, "due_date");
  if (due) invoice.dueDate = due;
  const updated = present(raw.updated_at);
  if (updated) invoice.sourceUpdatedAt = updated;
  return invoice;
}

// ---------------------------------------------------------------------------
// Bank movements
// ---------------------------------------------------------------------------

/**
 * Bank movements are the ledger entries on each bank account's ledger account.
 * That covers every way money moves in Sage (customer receipts, supplier
 * payments, other payments and receipts, transfers, opening balances) from one
 * place, each movement once. Sage's `/bank_transactions` does not exist on a
 * UK trial (404), and adding contact_payments on top of ledger entries would
 * count each payment twice.
 *
 * A bank account is an asset, so a debit is money in (+) and a credit is money
 * out (-). Ledger entries are always in the business's base currency, so that
 * is the currency every entry carries. A bank account in another currency is
 * refused by assertBaseCurrencyBank before its entries are read.
 */
export function assertBaseCurrencyBank(bank: SageBankAccount, baseCurrency: string): void {
  const own = present(bank.currency?.id);
  if (own && own !== baseCurrency) {
    throw bad(
      "bank account",
      bank.id,
      `(${bank.displayed_as ?? "unnamed"}) is in ${own}, but Sage's ledger entries are in ${baseCurrency}. Foreign-currency bank accounts are not supported yet, so the sync stops rather than show a wrong balance`,
    );
  }
}

export function normalizeBankEntry(raw: SageLedgerEntry, bank: SageBankAccount, baseCurrency: string): BankTransaction {
  const what = "ledger entry";
  const ledgerId = bank.ledger_account?.id;
  if (!ledgerId) throw bad("bank account", bank.id, "has no ledger account");
  const date = isoDate(raw.date, what, raw.id, "date");
  if (!date) throw bad(what, raw.id, "has no date");
  const debit = raw.debit === null || raw.debit === undefined ? 0 : parseAmount(raw.debit, what, raw.id, "debit");
  const credit = raw.credit === null || raw.credit === undefined ? 0 : parseAmount(raw.credit, what, raw.id, "credit");
  if ((raw.debit === null || raw.debit === undefined) && (raw.credit === null || raw.credit === undefined)) {
    throw bad(what, raw.id, "has neither a debit nor a credit");
  }
  const description = present(raw.details) ?? present(raw.transaction_type?.displayed_as) ?? present(raw.displayed_as);
  if (!description) throw bad(what, raw.id, "has no details or type to describe it");
  assertBaseCurrencyBank(bank, baseCurrency);
  const currency = baseCurrency;

  const txn: BankTransaction = {
    id: canonicalId(raw.id),
    source: SOURCE,
    sourceId: raw.id,
    bankAccountId: canonicalId(ledgerId),
    date,
    amount: cents(debit - credit),
    currency,
    description,
  };
  const contact = raw.contact?.id;
  if (contact) txn.partyId = canonicalId(contact);
  const updated = present(raw.updated_at);
  if (updated) txn.sourceUpdatedAt = updated;
  return txn;
}
