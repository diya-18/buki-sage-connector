# Submission note

## What I pulled, and what I left out

Four things, all read-only (the sign-in asks for Sage's `readonly` scope):

- **Ledger accounts** become LedgerAccount: name, nominal code, and type from Sage's group, where `CAPITAL` means equity.
- **Contacts** become Party: customer, supplier or both. Any other contact type is skipped.
- **Sales and purchase invoices, with their lines** become Invoice. `total` and `outstanding` are Sage's own figures, VAT included, and I never recompute them from payments. Line `net` is Sage's VAT-exclusive line amount, so "software spend" is purchase-invoice line nets on accounts with "software" in the name. A missing due date is left absent, never defaulted.
- **Bank accounts' ledger entries** become BankTransaction (debit = money in). `/bank_transactions` returns 404 on the trial, so cash comes from the ledger. A sync only succeeds if each account's entries add up to Sage's own balance to the penny. All 5 of mine do.

Left out: credit notes (Buki said they can be out of scope), payments on account, opening balances, journals, products and tax rates. None of the questions needs them. The connector is about 950 lines.

## How it stays in sync

Every sync, the first and every later one, pulls everything and lets the kit compare it with the store. That gives added, changed and removed, deletions included. Nothing is written unless all four collections arrive. `npm run cron` repeats this every `SYNC_INTERVAL_SECONDS`. A full pull of my 722 records takes about 25 seconds. When I edited an invoice's due date in the Sage website with cron running every minute, the next run printed `changed 1`, and "who owes us money" went from 49 invoices / £99,756 to 50 / £101,976. So a change shows up within one interval.

## When Sage is slow, down, or returns something unexpected

- **Slow or down:** each request times out after 20 seconds. Timeouts, 429s and 5xx errors are retried 3 times with backoff, honouring `Retry-After`. Then the sync fails.
- **A 401 or 403:** not retried. The error says to check `SAGE_BUSINESS_ID` or run `npm run sage:auth`.
- **Something unexpected:** the sync fails instead of guessing. That covers an unknown invoice status, an amount that isn't a number, a missing currency or contact, a repeated id, fewer records than Sage's `$total`, or cash that doesn't reconcile.
- **Tokens:** the 5-minute access token refreshes itself. If the refresh token is dead, the error says to run `npm run sage:auth`.

In every failure, the kit keeps the last good data. The sync prints one `fail` line saying why. Answers keep showing the old numbers with their old "synced at" time, so a failure never shows up as zeros. I checked this by breaking it on purpose: a wrong business id, a broken refresh token, and Wi-Fi off mid-sync.

## What I would still worry about

- **"Who owes us money" won't match Sage's Aged Debtors.** On my trial, Buki says £99,756 overdue and Sage says £94,930. The £4,825.57 gap is unapplied credit notes, payments on account and opening balances, to the penny. A founder would see two numbers, so I'd pull those three next. (Also, Sage's dashboard Aged debt widget only covers about a year, so it showed £5,013.)
- **Full pulls won't scale** to years of history or Sage's rate limit. Next I'd move to `updated_or_created_since`, plus a separate check for deletions.
- **Two syncs at once can log each other out**, because Sage rotates the refresh token on every refresh. That's handled within one process, not across processes.
- **If nothing syncs for 31 days, sign-in has to be done again.** `npm run health` warns 5 days ahead; there's no other alert.
- **Foreign-currency bank accounts** stop the sync with a clear message. Ledger entries are only in the base currency, and my trial has none to test with.
- **Sage's test-data pack:** Postman now charges for data files, so I used Newman. The collection had three bugs: duplicate opening balances, 62 of 68 payments failing, and one invoice due before it was issued. I fixed and checked each one. The pack is dated 2025 and posts every bill to one account, so I added a few October and November 2026 bills to have a "last month" with software in it. On its own, the pack can't answer one of the two required questions.

## Questions I asked

1. Does a laptop on "Computer & Software" count as software? [link] — I count it, by account name.
2. What should the founder see when the Sage sign-in expires? [link] — Old numbers with their date, plus a "run sage:auth" message.
3. Whose "today" decides overdue, UK or India? [link] — The machine's date for now.
4. Should an unknown invoice status fail the sync, or skip the invoice? [link] — Fail, and keep the last good data.

Already answered in Discussions, and followed: "who owes us money" means overdue invoices only, use Sage's outstanding, credit notes can be out of scope, full pulls are fine, and a duplicate id or an inconsistent pull fails the sync.
