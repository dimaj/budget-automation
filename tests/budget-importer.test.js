const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const code = ['email_integration.gs', 'entrypoints.gs']
  .map(file => fs.readFileSync(path.join(__dirname, '../google-scripts', file), 'utf8'))
  .join('\n');

function fixture({ enabled = true, lockAvailable = true } = {}) {
  const props = new Map(enabled ? [['budgetImporterWritesEnabled', 'true']] : []);
  const counts = { search: [], pages: [], batches: [], submits: [], logs: [], archive: 0, releases: 0, from: 0, body: 0 };
  const threads = [];
  const label = name => ({
    getName: () => name,
    getThreads: (offset, max) => {
      assert(Number.isInteger(offset) && Number.isInteger(max));
      counts.pages.push([name, offset, max]);
      return threads.filter(thread => thread.names.has(name)).slice(offset, offset + max);
    },
    addToThreads: batch => { counts.batches.push(batch.length); batch.forEach(thread => thread.names.add(name)); }
  });
  const globalLabels = { pending: label('pending'), ordersPending: label('orderPending') };
  const makeProvider = name => ({
    enabled: true, name,
    labels: { transactionDone: label(name + 'Done'), ordersDone: label(name + 'OrdersDone'), ...globalLabels },
    account: account => ({ account }),
    functToRun: row => {
      counts.submits.push([name, row.amount]);
      return true;
    }
  });
  const providers = { ynab: makeProvider('ynab'), actual: makeProvider('actual') };
  const ctx = vm.createContext({
    budgetProviders: providers, globalLabels,
    Logger: { log: value => counts.logs.push(String(value)) },
    GmailApp: {
      search: (query, offset, max) => {
        assert.equal(offset, 0); assert.equal(max, 25);
        counts.search.push(query);
        return threads.filter(thread => !thread.names.size && thread.discoverable).slice(0, max);
      },
      getMessagesForThreads: batch => { assert(batch.length <= 20); return batch.map(thread => thread.messages); }
    },
    LockService: { getScriptLock: () => ({
      tryLock: () => lockAvailable, releaseLock: () => counts.releases++
    }) },
    getPropertyValue: key => props.has(key) ? props.get(key) : null,
    updatePropertyValue: (key, value) => value === null ? props.delete(key) : props.set(key, value),
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      computeDigest: (_, value) => crypto.createHash('sha256').update(value).digest(),
      base64EncodeWebSafe: data => data.toString('base64url')
    },
    IsNullOrUndefined: value => value == null,
    getValueFromMatchAtIndex: (match, index) => match?.[index],
    parseAmount: value => value ? Number.parseFloat(value.replace(',', '')) : undefined
  });
  vm.runInContext(code, ctx);
  function add(id, amounts, names = ['pending']) {
    const thread = {
      names: new Set(names),
      messages: amounts.map(amount => ({
        getFrom: () => { counts.from++; return amount === null ? 'unknown@example.com' : 'alerts@info6.citi.com'; },
        getBody: () => { counts.body++; return '<span>Merchant</span><span>Example</span><span>Amount</span><span>$' + amount + '</span>'; }
      })),
      getId: () => id,
      getLabels: () => [...thread.names].map(label),
      addLabel: value => { thread.names.add(value.getName()); return thread; },
      removeLabel: value => { thread.names.delete(value.getName()); return thread; },
      moveToArchive: () => { counts.archive++; return thread; }
    };
    threads.push(thread);
    return thread;
  }
  return { add, counts, props, providers, ctx, run: () => vm.runInContext('budgetAutomation()', ctx) };
}

test('default audit performs no label or provider mutations', () => {
  const f = fixture({ enabled: false });
  const t = f.add('one', [42]);
  f.run();
  assert.deepEqual(f.counts.submits, []);
  assert.equal(f.counts.search.length, 0);
  assert.equal(f.counts.archive, 0);
  assert.equal(f.props.size, 0);
  assert(t.names.has('pending'));
  assert(f.counts.logs.some(log => log.includes('rows=1')));
});

test('entrypoint imports bounded batches, reads each body once and skips completed provider', () => {
  const f = fixture();
  for (let i = 0; i < 25; i++) f.add(String(i), [42], ['pending', 'ynabDone']);
  f.run();
  assert.equal(f.counts.submits.length, 20);
  assert(f.counts.submits.every(([name]) => name === 'actual'));
  assert.equal(f.counts.body, 20);
  assert.equal(f.counts.from, 20);
  assert.equal(f.counts.archive, 20);
  assert.equal(f.counts.search.length, 2);
  f.run();
  assert.equal(f.counts.archive, 25);
  assert.equal(f.counts.submits.length, 25);
});

test('labeler batches rather than reading message subjects', () => {
  const f = fixture();
  for (let i = 0; i < 25; i++) f.add(String(i), [42], []).discoverable = true;
  f.run();
  assert.deepEqual(f.counts.batches, [25]);
  assert.equal(f.counts.from, 20);
  assert.equal(f.counts.body, 20);
});

test('timeout after provider commits leaves row in flight and never repeats the write', () => {
  const f = fixture();
  const t = f.add('partial', [12, 13]);
  let calls = 0;
  f.providers.actual.functToRun = row => {
    f.counts.submits.push(['actual', row.amount]);
    if (++calls === 2) throw Error('ambiguous timeout');
    return true;
  };
  f.run();
  assert(t.names.has('ynabDone'));
  assert(!t.names.has('actualDone'));
  assert(t.names.has('pending'));
  const key = 'budgetImporterJournal:CreditCard:actual:partial';
  const state = JSON.parse(f.props.get(key));
  assert.equal(state.next, 1);
  assert.equal(state.inFlight, true);
  const submitted = f.counts.submits.length;
  f.run();
  assert.equal(f.counts.submits.length, submitted);
  // Simulate user confirming the second row did NOT commit.
  f.props.set(key, JSON.stringify({ ...state, inFlight: false }));
  f.providers.actual.functToRun = row => { f.counts.submits.push(['actual', row.amount]); return true; };
  f.run();
  assert.equal(f.counts.submits.length, submitted + 1);
  assert(t.names.has('actualDone'));
  assert(!t.names.has('pending'));
  assert(!f.props.has(key));
});

test('Gmail done-label error after successful writes resumes labeling without reposting', () => {
  const f = fixture();
  const t = f.add('labelerror', [42]);
  const original = t.addLabel;
  t.addLabel = () => { throw Error('gmail quota'); };
  assert.throws(f.run, /quota/);
  assert.equal(f.counts.submits.length, 1);
  assert(t.names.has('pending'));
  assert.equal(f.counts.releases, 1);
  t.addLabel = original;
  f.run();
  assert.equal(f.counts.submits.length, 2);
  assert(!t.names.has('pending'));
});

test('no parser match stays pending; retained threads do not starve later pages', () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) f.add(String(i), [null]);
  const good = f.add('later', [42]);
  f.run();
  assert.equal(f.counts.submits.length, 0);
  assert.equal(f.props.get('budgetImporterCursor:CreditCard'), '20');
  f.run();
  assert.equal(f.counts.submits.length, 2);
  assert(!good.names.has('pending'));
});

test('overlapping invocation exits without Gmail I/O', () => {
  const f = fixture({ lockAvailable: false });
  f.add('one', [42]);
  f.run();
  assert.equal(f.counts.pages.length, 0);
  assert.equal(f.counts.search.length, 0);
  assert.equal(f.counts.submits.length, 0);
});

test('changed parser rows after a partially processed thread require reconciliation', () => {
  const f = fixture();
  const t = f.add('changed', [42]);
  f.providers.actual.functToRun = () => false;
  f.run();
  const key = 'budgetImporterJournal:CreditCard:actual:changed';
  const state = JSON.parse(f.props.get(key));
  f.props.set(key, JSON.stringify({ ...state, inFlight: false }));
  t.messages.push(...f.add('dummy', [43], []).messages);
  f.providers.actual.functToRun = () => { throw Error('must not submit'); };
  f.run();
  assert(t.names.has('pending'));
  assert(f.counts.logs.some(log => log.includes('changed rows')));
});

test('runtime cutoff preserves confirmed row progress and resumes next run', () => {
  const f = fixture();
  const t = f.add('deadline', [12, 13]);
  let now = 0;
  f.ctx.Date = { now: () => now };
  f.providers.ynab.functToRun = row => {
    f.counts.submits.push(['ynab', row.amount]);
    now += 240001;
    return true;
  };
  f.run();
  const key = 'budgetImporterJournal:CreditCard:ynab:deadline';
  const state = JSON.parse(f.props.get(key));
  assert.equal(state.next, 1);
  assert.equal(state.inFlight, false);
  assert(t.names.has('pending'));
  assert.equal(f.counts.submits.length, 1);
  f.providers.ynab.functToRun = row => {
    f.counts.submits.push(['ynab', row.amount]);
    return true;
  };
  f.run();
  assert.deepEqual(f.counts.submits, [['ynab', -12], ['ynab', -13], ['actual', -12], ['actual', -13]]);
  assert(!t.names.has('pending'));
});

test('order queue uses separate provider done labels and preserves card completion', () => {
  const f = fixture();
  const t = f.add('order', [], ['orderPending', 'ynabDone']);
  t.messages = [{
    getFrom: () => 'auto-confirm@amazon.com',
    getBody: () => '<a href="orderId=123">123-1234567-1234567</a> Order Total $19.99'
  }];
  f.run();
  assert(t.names.has('ynabOrdersDone'));
  assert(t.names.has('actualOrdersDone'));
  assert(!t.names.has('orderPending'));
  assert.deepEqual(f.counts.submits, [['ynab', -19.99], ['actual', -19.99]]);
});
