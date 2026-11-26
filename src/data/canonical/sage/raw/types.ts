/**
 * Sage Accounting v3.1 shapes, as the API returns them with `attributes=all`.
 * Only the fields the connector reads are typed; everything is optional or
 * nullable because Sage omits or nulls fields freely, and normalize.ts decides
 * what a missing one means. Amounts arrive as decimal strings ("120.0").
 *
 * Checked against a live UK trial business on 25 Nov 2026 for ledger accounts,
 * contacts, bank accounts and artefact statuses.
 */

export interface SageRef {
  id: string;
  displayed_as?: string | null;
  $path?: string;
}

/** Every list endpoint answers with this envelope. Follow $next until null. */
export interface SageList<T> {
  $total?: number;
  $page?: number;
  $next?: string | null;
  $back?: string | null;
  $itemsPerPage?: number;
  $items?: T[];
}

/** Sage numbers money as strings; the client accepts either and normalize parses. */
export type SageAmount = string | number | null | undefined;

export interface SageLedgerAccount {
  id: string;
  displayed_as?: string | null;
  updated_at?: string | null;
  name?: string | null;
  nominal_code?: number | string | null;
  /** ASSET, LIABILITY, CAPITAL, INCOME or EXPENSE. Note CAPITAL, not EQUITY. */
  ledger_account_group?: SageRef | null;
  ledger_account_type?: SageRef | null;
}

export interface SageContact {
  id: string;
  displayed_as?: string | null;
  updated_at?: string | null;
  name?: string | null;
  /** CUSTOMER and/or VENDOR. */
  contact_types?: SageRef[] | null;
  email?: string | null;
}

export interface SageInvoiceLine {
  id?: string;
  displayed_as?: string | null;
  description?: string | null;
  ledger_account?: SageRef | null;
  /** Before VAT, after line discount. */
  net_amount?: SageAmount;
  tax_amount?: SageAmount;
  total_amount?: SageAmount;
}

/** sales_invoices and purchase_invoices share this shape. */
export interface SageInvoice {
  id: string;
  displayed_as?: string | null;
  updated_at?: string | null;
  contact?: SageRef | null;
  invoice_number?: string | null;
  /** Purchase invoices: the supplier's own invoice number. */
  vendor_reference?: string | null;
  date?: string | null;
  due_date?: string | null;
  /** artefact_statuses: UNPAID, PART_PAID, PAID, VOID, DRAFT, DISPUTED (and quote-only ones). */
  status?: SageRef | null;
  currency?: SageRef | null;
  net_amount?: SageAmount;
  tax_amount?: SageAmount;
  total_amount?: SageAmount;
  outstanding_amount?: SageAmount;
  invoice_lines?: SageInvoiceLine[] | null;
}

export interface SageBankAccount {
  id: string;
  displayed_as?: string | null;
  updated_at?: string | null;
  /** The bank's own ledger account: what the Finance module names it by. */
  ledger_account?: SageRef | null;
  /** Sage's own running balance. Used to check that cash reconciles, never shown as cash. */
  balance?: SageAmount;
  /** Null means the business's base currency. */
  currency?: SageRef | null;
  is_active?: boolean | null;
}

/** One line of the double-entry ledger. For a bank (asset) account, debit is money in. */
export interface SageLedgerEntry {
  id: string;
  displayed_as?: string | null;
  updated_at?: string | null;
  date?: string | null;
  ledger_account?: SageRef | null;
  transaction?: SageRef | null;
  transaction_type?: SageRef | null;
  details?: string | null;
  contact?: SageRef | null;
  debit?: SageAmount;
  credit?: SageAmount;
}

export interface SageFinancialSettings {
  base_currency?: SageRef | null;
}

export interface SageBusiness {
  id: string;
  name?: string | null;
  displayed_as?: string | null;
}
