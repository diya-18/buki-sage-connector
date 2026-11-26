/**
 * The Sage provider: the one object the registry hands to the rest of the
 * kit. It wires client + normalize, plus one check of its own: cash per bank
 * account must add up to the balance Sage itself reports, or the pull fails.
 */

import type { FinanceProvider } from "../providers/types";
import type { BankTransaction, Invoice } from "../types";
import { readTokens } from "./auth";
import { configFromEnv, describe, SageClient, SageError } from "./client";
import { assertBaseCurrencyBank, normalizeBankEntry, normalizeContact, normalizeInvoice, normalizeLedgerAccount, parseAmount } from "./normalize";
import type {
  SageBankAccount,
  SageBusiness,
  SageContact,
  SageFinancialSettings,
  SageInvoice,
  SageLedgerAccount,
  SageLedgerEntry,
} from "./raw/types";

/** Warn in health() when the refresh token has fewer days than this left. */
const REFRESH_WARN_DAYS = 5;
/** Ledger entries from the start; Sage otherwise may default to a recent window. */
const LEDGER_FROM_DATE = "1900-01-01";

const client = () => new SageClient(configFromEnv());

export function createSageProvider(make: () => SageClient = client): FinanceProvider {
  return {
    source: "sage",

    async health() {
      try {
        const config = configFromEnv();
        const business = await make().get<SageBusiness>(`businesses/${config.businessId}`);
        let detail = `Connected to Sage business "${business.name ?? business.displayed_as ?? config.businessId}"`;
        const tokens = await readTokens();
        if (tokens?.refreshExpiresAt) {
          const days = (Date.parse(tokens.refreshExpiresAt) - Date.now()) / 86_400_000;
          if (days < REFRESH_WARN_DAYS) detail += `; the Sage sign-in expires in ${Math.max(0, Math.floor(days))} days unless a sync runs, then npm run sage:auth is needed`;
        }
        return { ok: true, detail };
      } catch (err) {
        const kind = err instanceof SageError ? err.kind : "unknown";
        return { ok: false, detail: `${kind}: ${describe(err)}` };
      }
    },

    async accounts() {
      const raw = await make().list<SageLedgerAccount>("ledger_accounts");
      return raw.map(normalizeLedgerAccount);
    },

    async parties() {
      const raw = await make().list<SageContact>("contacts");
      return raw.map(normalizeContact).filter((p) => p !== null);
    },

    // `since` is accepted and ignored: runSync replaces whole collections, so
    // returning only changed records would read as everything else deleted.
    async invoices(): Promise<Invoice[]> {
      const c = make();
      const sales = await c.list<SageInvoice>("sales_invoices");
      const purchases = await c.list<SageInvoice>("purchase_invoices");
      return [...sales.map((r) => normalizeInvoice(r, "sales")), ...purchases.map((r) => normalizeInvoice(r, "purchase"))];
    },

    async bankTransactions(): Promise<BankTransaction[]> {
      const c = make();
      const settings = await c.get<SageFinancialSettings>("financial_settings");
      const base = settings?.base_currency?.id;
      if (!base) throw new SageError("shape", "Sage financial_settings has no base currency");
      const banks = await c.list<SageBankAccount>("bank_accounts");
      const out: BankTransaction[] = [];
      for (const bank of banks) {
        const ledgerId = bank.ledger_account?.id;
        if (!ledgerId) throw new SageError("shape", `Sage bank account ${bank.id} has no ledger account`);
        assertBaseCurrencyBank(bank, base); // before reading its entries, so the error names the real cause
        const entries = await c.list<SageLedgerEntry>("ledger_entries", { ledger_account_id: ledgerId, from_date: LEDGER_FROM_DATE });
        // Sage filters by ledger account; trust but verify, or one bad filter puts every entry in every bank.
        const stray = entries.find((e) => e.ledger_account?.id && e.ledger_account.id !== ledgerId);
        if (stray) throw new SageError("shape", `ledger_entries for bank ${bank.displayed_as ?? bank.id} returned entry ${stray.id} from another account`);
        const txns = entries.map((e) => normalizeBankEntry(e, bank, base));
        assertReconciles(bank, txns);
        out.push(...txns);
      }
      return out;
    },
  };
}

/** Sum of movements must equal Sage's own balance for the account, to the penny. */
function assertReconciles(bank: SageBankAccount, txns: BankTransaction[]): void {
  if (bank.balance === null || bank.balance === undefined) return; // nothing to check against; the Finance module already says "running total"
  const expected = parseAmount(bank.balance, "bank account", bank.id, "balance");
  const summed = Math.round(txns.reduce((s, t) => s + t.amount, 0) * 100) / 100;
  if (Math.abs(summed - expected) >= 0.005) {
    throw new SageError(
      "shape",
      `cash for ${bank.displayed_as ?? bank.id} does not reconcile: ${txns.length} ledger entries add up to ${summed.toFixed(2)} but Sage reports a balance of ${expected.toFixed(2)}`,
    );
  }
}

export const sageProvider = createSageProvider();
