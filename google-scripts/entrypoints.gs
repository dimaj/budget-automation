/**
 * Updates Amazon transaction comments to convert order numbers to links
 */
function updateAmazonTransactionComments() {
  const fiveDaysMillis = 5 * 24 * 3600 * 1000;
  const since = getDateString(-1 * fiveDaysMillis , "PST", "YYYY-MM-dd");

  const accounts = ['chase_amazon', 'amazon_gc']
    .map(accountName => getProviderConfigs(accountName));

  // iterate over all enabled providers
  const providers = Object.values(budgetProviders)
    // filter out those providers that are disabled and does not have 'getTransactions' method
    .filter(provider => provider.enabled 
                        && provider.api.hasOwnProperty('getTransactions')
                        && provider.api.hasOwnProperty('updateTransactions')
                        && provider.api.hasOwnProperty('updateTransactionMemoForAmazon')
    )
    .map(provider => ({ provider, transactions: accounts.map(account => account[provider.name].account)
      .flatMap(accountId => provider.api.getTransactions({ since, accountId }))
    }))
    .map(results => {
      // filter out transactions
      const transactions = results.transactions
        .map(transaction => results.provider.api.updateTransactionMemoForAmazon(transaction, /^\s*(\d{3,7}-?){3}/))
        .filter(transaction => !IsNullOrUndefined(transaction))

      // if there are no transactions to update, exit out
      if (transactions.length === 0) return true;

      Logger.log(`About to update ${transactions.length} transactions for ${results.provider.name}`);
      const responses = results.provider.api.updateTransactions(transactions);
      const rv = responses
        .map(response => Math.round(response.getResponseCode() / 100) === 2)
        .reduce((res, cur) => res && cur, true);
      if (!rv) {
        Logger.log(`Failed to update transaction(s)`);
      }
    });
}

// Keep each invocation below the six-minute Apps Script limit. A single
// remote request can still exceed the remaining time; the row journal handles
// that case conservatively.
const budgetImportLimits = { labelBatch: 25, pendingBatch: 20, runtimeMs: 240000 };

function budgetAutomation() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    Logger.log('Budget importer: another invocation is running.');
    return;
  }
  try {
    const deadline = Date.now() + budgetImportLimits.runtimeMs;
    if (getPropertyValue('budgetImporterWritesEnabled') !== 'true') {
      Logger.log('Budget importer: writes disabled; auditing pending threads only.');
      budgetAutomationAudit(deadline);
      return;
    }

    emailLabler(deadline);
    const providers = Object.values(budgetProviders).filter(provider => provider.enabled);
    if (!providers.length) return;
    const queues = budgetPendingQueues();
    const ordersFirst = getPropertyValue('budgetImporterOrdersFirst') === 'true';
    // Alternate which queue gets first access to the runtime budget.
    updatePropertyValue('budgetImporterOrdersFirst', String(!ordersFirst));
    if (ordersFirst) queues.reverse();
    for (const [label, type] of queues) {
      if (Date.now() >= deadline) break;
      if (!label) continue;
      budgetProcessQueue(label, type, providers, deadline);
    }
  } finally {
    lock.releaseLock();
  }
}

function budgetPendingQueues() {
  return [
    [globalLabels.pending, emailType.CREDIT_CARD],
    [globalLabels.ordersPending, emailType.ORDER]
  ];
}

// Read-only with respect to transactions, pending labels and retry state.
// For other pages, call budgetAutomationAudit(undefined, offset) from a
// temporary manually invoked wrapper.
function budgetAutomationAudit(deadline = Date.now() + budgetImportLimits.runtimeMs, offset = 0) {
  const providers = Object.values(budgetProviders).filter(provider => provider.enabled);
  for (const [label, type] of budgetPendingQueues()) {
    if (!label || Date.now() >= deadline) continue;
    const threads = label.getThreads(offset, budgetImportLimits.pendingBatch);
    const messages = threads.length ? GmailApp.getMessagesForThreads(threads) : [];
    for (let i = 0; i < threads.length && Date.now() < deadline; i++) {
      const thread = threads[i];
      const names = thread.getLabels().map(l => l.getName());
      const rows = budgetExtractRows(messages[i], type);
      const states = providers.map(provider => {
        const done = budgetDoneLabel(provider, type);
        const journal = getPropertyValue(budgetJournalKey(thread, type, provider));
        return provider.name + ':' + (names.includes(done.getName()) ? 'done' : journal || 'pending');
      });
      Logger.log('Audit thread ' + thread.getId() + ' ' + type + ' rows=' + rows.length + ' ' + states.join(' '));
    }
  }
}

function budgetExtractRows(messages, type) {
  return messages.flatMap(message => extractFieldsFromMessage(message, type))
    .filter(row => row != null && row !== false);
}

function budgetProcessQueue(label, type, providers, deadline) {
  const cursorKey = 'budgetImporterCursor:' + type;
  let offset = Math.max(0, Number(getPropertyValue(cursorKey)) || 0);
  let threads = label.getThreads(offset, budgetImportLimits.pendingBatch);
  // A previous page may have shrunk, or the queue may have been emptied.
  if (!threads.length && offset) {
    offset = 0;
    threads = label.getThreads(0, budgetImportLimits.pendingBatch);
  }
  const messages = threads.length ? GmailApp.getMessagesForThreads(threads) : [];
  let visited = 0;
  let removed = 0;
  for (let i = 0; i < threads.length && Date.now() < deadline; i++) {
    const thread = threads[i];
    const names = thread.getLabels().map(l => l.getName());
    const allDone = providers.every(provider => names.includes(budgetDoneLabel(provider, type).getName()));
    const rows = allDone ? [] : budgetExtractRows(messages[i], type);
    if (!allDone && (!rows.length || rows.some(row => !Number.isFinite(row.amount)))) {
      Logger.log('No valid complete parser result; leaving pending thread ' + thread.getId());
      visited++;
      continue;
    }
    let complete = true;
    for (const provider of providers) {
      if (!processEmail(thread, rows, provider, type, names, deadline)) complete = false;
    }
    if (complete) {
      // If archiving fails, leave the pending label so a later run can finish.
      thread.moveToArchive().removeLabel(label);
      removed++;
    }
    visited++;
  }
  // Adjust for our own removals; retained or ambiguous threads must not
  // permanently occupy the first page. Gmail can reorder concurrently, so
  // this is a best-effort round-robin cursor, not a delivery checkpoint.
  const next = visited === threads.length && threads.length < budgetImportLimits.pendingBatch
    ? 0 : offset + visited - removed;
  updatePropertyValue(cursorKey, String(next));
  Logger.log('Budget importer ' + type + ': inspected=' + visited + ', completed=' + removed + ', nextOffset=' + next);
}

/**
 * Adds proper labels to emails that have been automatically
 * categorized and therefore not labled by gmail automation
 * @return {void}
 */
function emailLabler(deadline = Date.now() + budgetImportLimits.runtimeMs) {
  const labelerConfig = {
    transactions: {
      emailList: [
        'no.reply.alerts@chase.com',
        'alerts@info6.citi.com',
        'alerts@notify.wellsfargo.com',
        'discover@services.discover.com'
      ].join(' OR '),
      labelToAdd: globalLabels.pending,
      searchString: `Merchant -{"You've reached your pre-set balance"}`
    },
    orders: {
      emailList: [
        'auto-confirm@amazon.com'
      ].join(' OR '),
      labelToAdd: globalLabels.ordersPending,
      searchString: `subject:("Your Amazon.com order" OR "Your refund") ("Order Confirmation" OR "Refund Confirmation")`
    }
  };

  const labelsToExclude = Object.keys(budgetProviders)
    .flatMap(provider => Object.values(budgetProviders[provider].labels))
    .map(label => `-label:${label.getName().replace(' ', '-').replace('/', '-')}`)
    .reduce((res, cur) => res.includes(cur) ? res : [...res, cur], [])
    .join(' ');

  for (const config of Object.values(labelerConfig)) {
    if (Date.now() >= deadline) break;
    const threads = GmailApp.search(
      `${labelsToExclude} from:( ${config.emailList} ) ${config.searchString}`,
      0, budgetImportLimits.labelBatch);
    if (threads.length) config.labelToAdd.addToThreads(threads);
    Logger.log(`Budget importer labeled ${threads.length} threads.`);
  }
}

/**
 * Performs the end of the month cleanup
 */
function endOfMonthCleanup() {
  Object.values(budgetProviders)
    // filter out those providers that are disabled and does not have 'cleanup' method
    .filter(provider => provider.enabled && provider.api.hasOwnProperty('cleanup'))
    .forEach(provider => {
      provider.api.cleanup()
    });
}

/**
 * Performs the end of the month cleanup
 */
function automaticSavingsPlan() {
  Object.values(budgetProviders)
    // filter out those providers that are disabled and does not have 'cleanup' method
    .filter(provider => provider.enabled && provider.api.hasOwnProperty('automaticSavingsPlan'))
    .forEach(provider => {
      provider.api.automaticSavingsPlan()
    });
}

/**
 * Updates account with current stock account value
 */
function updateStocks() {
  const providers = Object.keys(budgetProviders)
    .filter(provider => budgetProviders[provider].enabled)
    .map(provider => budgetProviders[provider]);

  providers.forEach(provider => {
    const accounts = stocksProcessor.getInvestmentAccounts(provider);
    accounts.forEach(account => {
      const accountName = (typeof account === 'string') ? account : account.name;
      const curValue = provider.api.getAccountValue(accountName);
      const portfolioValue = stocksProcessor.getPortfolioValue(provider, accountName);
      const diff = Math.round((portfolioValue - curValue) * 100) / 100;
      Logger.log(`total: ${portfolioValue}`);

      if (Math.abs(diff) >= 1) {
        console.log(`About to add a transaction for $${diff}`);
        const transaction = {
          [provider.name]: accountName,
          account_id: account.id,
          amount: diff,
          merchant: 'Fidelity',
          notes: "Daily Account Balance Update",
          cleared: true
        };
        provider.api.processTransaction(transaction);

      } else {
        console.log(`Amount is '$${diff}'. No need to enter a new transaction.`);
      }
    });
  });
}
