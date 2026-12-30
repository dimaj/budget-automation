# Budget importer reliability patch

Base commit: `16d7088c0975ad7b64ac11662acc5e60bbc6b425` (public master).
Scope: Gmail-based `budgetAutomation` only. No changes to Actual, YNAB,
Firefly, account mapping, savings, stock, cleanup, or transaction dates.

## Why

The original entrypoint fetched all pending threads and searched Gmail without
a limit on each run, retrieved email subjects for logging during labeling,
and repeatedly read a message body during parsing. A provider could post
some rows and then fail before the provider's Gmail done label was applied.
The next trigger could then repost those rows.

The patch:
- Searches a maximum of 25 threads per discovery query, and adds labels in batches.
- Reads up to 20 pending threads per queue (credit card/order), batch-fetches
  their messages, and reads each parsed message's sender and body once.
- Uses a script lock and a best-effort 4-minute runtime cutoff. The next
  invocation can continue. Queue priority alternates, and a rotating cursor
  lets later pending threads proceed if earlier ones need review.
- Checks existing done labels by name rather than relying on object identity.
- Keeps unmatched or invalid parser results pending instead of silently
  removing the label. Review them; a pending thread isn't necessarily a
  missing transaction.
- Journals the next row per Gmail thread, transaction type, and provider.
  A successful response advances the journal; a Gmail error while labeling
  will not cause confirmed rows to be posted again. Each provider is independent.
  A failed or ambiguous provider request stops that provider for the thread
  and requires reconciliation before retry; other threads can progress.
- Defaults to audit mode until explicitly enabled.

## Deploy safely

1. In a local checkout, inspect the patch and use `git apply --check` before
   applying. Run `node --test tests/budget-importer.test.js`. Save a copy of
   the existing Apps Script code and note the active triggers. Compare the
   actual deployed code to the base revision (especially any local changes).
2. Pause the time-driven `budgetAutomation` trigger before editing the deployed
   script. Replace or merge only `entrypoints.gs` and `email_integration.gs`.
   Do not overwrite provider configuration or script properties.
3. Leave the new script property `budgetImporterWritesEnabled` unset or
   set to `false`. Manually run `budgetAutomation` once, then inspect
   Apps Script **Executions**. The audit does not label, archive, post to
   providers, or advance retry state. It reads a bounded pending page per
   queue and logs thread IDs, parser row count, and provider done/journal state.
   For another page, make a temporary manual wrapper such as
   `function auditPage2() { budgetAutomationAudit(undefined, 20); }`.
   Existing project initialization may still look up/create its usual labels.
4. **Reconcile legacy pending threads before enabling writes.** A missing
   provider done label does not prove a transaction was never posted: the old
   importer could fail after a partial write. Compare source emails to both
   registers, resolve or label only verified completed provider/thread pairs,
   and deal with partial rows manually (see below). Do not blanket-replay
   the backlog. Audit mode does not query the budget registers.
5. Once reconciled, set Script Property `budgetImporterWritesEnabled=true`.
   Run one manual execution, inspect logs and verify both registers against a
   few source alerts. Restore the original trigger only after the test succeeds.
   Start with the existing schedule; adjust batch sizes/schedule if quota
   errors continue. Gmail quota is shared per user; it resets 24 hours
   after the first request, not necessarily at midnight.

## Reconcile an ambiguous write

The log includes a key of the form
`budgetImporterJournal:CreditCard:actual:<thread-id>` and the zero-based
row index. Pause the trigger and inspect that Script Property, e.g.
`{"fingerprint":"...","next":1,"inFlight":true}`.

Use the source email(s) and the relevant register to check the indicated row:
- If confirmed posted, increment `next` by one and set `inFlight` to false.
- If positively confirmed absent, preserve `next` and set `inFlight` to false.
- If uncertain, leave the property unchanged; do not retry.
- If parsed rows changed, keep the journal intact until manually reconciling
  all affected rows. Never overwrite the fingerprint merely to bypass the guard.

On the next run the importer resumes at the confirmed next index. If all rows
are confirmed, it only applies the done label. It removes the journal after
that label succeeds. Don't delete the journal to force a retry; that can
repost earlier rows. If rolling back, first pause the trigger and reconcile
any outstanding journals/partial writes; the old code won't honor them.

## Limits and tests

This is deliberately not a migration to provider-native import IDs. It
minimizes duplicate risk by refusing automatic retries of ambiguous requests,
not an exactly-once guarantee. It inherits the old thread-level done-label
model (new messages joining an already completed Gmail thread are not fully
handled). The existing provider adapters and their success definitions are
unchanged. A single Gmail/API call or a very large thread can still overrun
the deadline, and other Apps Script projects can consume the same quota.
The journal fails closed if a property write or the execution is interrupted.

The Node test fixture mocks Gmail, Script Properties and provider calls; it
runs the actual Apps Script entrypoint logic. It does not connect to Gmail
or either budget API. The deployed code, real account quotas and actual
register contents are not verified by these tests.

Official docs:
- https://developers.google.com/apps-script/guides/services/quotas
- https://developers.google.com/apps-script/reference/gmail/gmail-app
- https://developers.google.com/apps-script/reference/gmail/gmail-label
