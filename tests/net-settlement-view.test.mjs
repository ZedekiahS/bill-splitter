import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { appSource } from './app-source.mjs';
import { createDialogLifecycle } from '../public/scripts/dialog-lifecycle.mjs';
import {
  netOffersMarkup,
  netJournalMarkup,
  openNetSettlement,
} from '../public/scripts/net-settlement-view.mjs';
import { netSettlementPlan } from '../public/scripts/net-settlement.mjs';
import { applyPayment } from '../public/scripts/ledger-core.mjs';
import { paymentGroups, settlementGroups } from '../public/scripts/settlement-plans.mjs';
import { getLanguage, setLanguage, t as translate } from '../public/scripts/i18n.mjs';

test('only owners confirming a cash transfer for another recipient see a delegated settlement', (t) => {
  const s = snapshot();
  s.ledger.ownerUid = 'alice';
  const f = fixture(t, s, 'alice', async () => {});
  assert.match(f.offer(), /Settle for payee/);
  f.open('recordNetSettlement', pair);
  assert.match(f.doc.body.textContent, /Check that Bob received \$20\.00/);
  assert.equal(f.doc.querySelector('form button').textContent, 'Settle for payee');
  s.expenses[0].amountCents = s.expenses[0].shares.a = 1000;
  f.open('recordNetSettlement', pair);
  assert.doesNotMatch(f.doc.body.textContent, /Check that Bob received/);
  assert.equal(f.doc.querySelector('form button').textContent, 'Approve offset');
});

const pair = JSON.stringify(['a', 'b']);
const labels = {
  memberName: (id) => ({ a: 'Alice', b: 'Bob', x: 'Owner' })[id],
  money: (cents) => '$' + (cents / 100).toFixed(2),
  escape: (value) =>
    String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
};
function snapshot(amount = 3000) {
  const bill = (id, from, to, cents) => ({
    id,
    title: 'Meal ' + id,
    date: '2026-11-09',
    version: 1,
    status: 'active',
    payerMemberId: to,
    amountCents: cents,
    shares: { [from]: cents },
    repaid: { [from]: 0 },
  });
  return {
    ledger: { id: crypto.randomUUID(), ownerUid: 'owner' },
    members: [
      { id: 'a', uid: 'alice' },
      { id: 'b', uid: 'bob' },
      { id: 'x', uid: 'owner' },
    ],
    expenses: [bill('one', 'a', 'b', amount), bill('two', 'b', 'a', 1000)],
    payments: [],
  };
}
function journal(plan) {
  return paymentGroups(
    plan.allocations.map((row, i) => ({
      ...row,
      id: 'line' + i,
      batchId: 'batch',
      netFromMemberId: plan.fromMemberId,
      netSettlement: true,
      type: 'payment',
      date: '2026-11-09',
    })),
  )[0];
}
const section = (start, end) =>
  appSource.slice(appSource.indexOf(start), appSource.indexOf(end, appSource.indexOf(start)));
const controllers = [
  section('async function loadData(', 'function syncBlocked('),
  section('function openDialog(', 'function confirmAction('),
  section('async function selectLedger(', "$('#ledger-picker').addEventListener"),
].join('\n');
function fixture(t, s, uid, send) {
  const dom = new JSDOM(
    '<select id="language-picker"></select><dialog><div id="dialog-content"></div></dialog>',
    { url: 'https://example.invalid' },
  );
  const doc = dom.window.document,
    dialog = doc.querySelector('dialog'),
    language = getLanguage();
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  setLanguage('en');
  t.after(() => {
    dom.window.close();
    setLanguage(language);
  });
  const other = snapshot(),
    snapshots = new Map([
      [s.ledger.id, s],
      [other.ledger.id, other],
    ]);
  const store = {
    mode: 'api',
    currentUser: { uid },
    saveDraftCommand: send,
    listLedgers: async () => [s.ledger, other.ledger],
    loadLedger: async (id) => snapshots.get(id),
  };
  let completion;
  const notifications = [],
    state = { snapshot: s, store, view: 'settlements' };
  const context = vm.createContext({
    state,
    dialogs: createDialogLifecycle({ dialog }),
    $: (selector) => doc.querySelector(selector),
    icon: () => '',
    t: translate,
    toast: (message) => notifications.push(message),
    errorMessage: (error) => error.message,
    params: new URLSearchParams(),
    render: () => {},
    URL,
    location: dom.window.location,
    history: dom.window.history,
    replaceUrl: (url) => dom.window.history.replaceState(null, '', url),
    window: { scrollTo() {} },
    FormData: dom.window.FormData,
  });
  vm.runInContext(
    'let loadingData=0,dataGeneration=0,saving=0,autoSync=null;\n' + controllers,
    context,
  );
  const options = {
    ...labels,
    state,
    errorSlot: context.errorSlot,
    openDialog: context.openDialog,
    finishSave: context.finishSave,
    submitForm: (...args) => (completion = context.submitForm(...args)),
  };
  return {
    doc,
    store,
    state,
    other,
    context,
    notifications,
    offer: () => netOffersMarkup(settlementGroups(s.expenses), s, store, labels),
    open: (command, subject) => openNetSettlement(command, subject, options),
    submit: (form = doc.querySelector('form')) => {
      form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      return completion;
    },
  };
}

test('signed-in permissions, cash direction and per-bill offsets match the reviewed amount', async (t) => {
  const s = snapshot(),
    calls = [],
    f = fixture(t, s, 'bob', async (...args) => {
      calls.push(args);
      return { status: 'completed', id: 'batch' };
    });
  assert.match(f.offer(), /Review and settle/);
  for (const [actor, permitted] of [
    ['alice', false],
    ['stranger', false],
    ['owner', true],
  ]) {
    const markup = netOffersMarkup(
      settlementGroups(s.expenses),
      s,
      { ...f.store, currentUser: { uid: actor } },
      labels,
    );
    assert.equal(markup.includes('data-net-command="recordNetSettlement"'), permitted);
  }
  f.open('recordNetSettlement', pair);
  assert.match(f.doc.body.textContent, /Alice → Bob/);
  assert.match(
    f.doc.body.textContent,
    /Offset \$10.00 in each direction. Actual transfer: \$20.00/,
  );
  assert.match(
    f.doc.body.textContent,
    /Meal two · Bob → AliceOffset \$10.00, actual transfer \$0.00/,
  );
  assert.equal(f.doc.querySelector('form button').textContent, 'Confirm the transfer was received');
  await f.submit();
  assert.deepEqual(calls[0].slice(0, 3), [
    s.ledger.id,
    'recordNetSettlement',
    [netSettlementPlan(s.expenses, 'a', 'b')],
  ]);
  assert.equal(f.notifications.at(-1), 'Both debts have been settled.');
  s.ledger.status = 'archived';
  assert.doesNotMatch(f.offer(), /Review and settle/);
});

test('after a member leaves, only the owner can record or reverse an equal offset', (t) => {
  const s = snapshot(1000);
  Object.assign(s.members[0], { uid: null, departedAt: '2026-11-10T12:00:00Z' });
  const { store } = fixture(t, s, 'bob', async () => {});
  const group = journal(netSettlementPlan(s.expenses, 'a', 'b'));
  for (const [uid, allowed] of [
    ['bob', false],
    ['owner', true],
  ]) {
    const offer = netOffersMarkup(
      settlementGroups(s.expenses),
      s,
      { ...store, currentUser: { uid } },
      labels,
    );
    assert.equal(offer.includes('data-net-command="recordNetSettlement"'), allowed);
    assert.equal(
      netJournalMarkup(group, s, uid, labels).includes('data-net-command="reverseNetSettlement"'),
      allowed,
    );
  }
  s.expenses[0].amountCents = s.expenses[0].shares.a = 1200;
  const offer = netOffersMarkup(settlementGroups(s.expenses), s, store, labels);
  assert.match(offer, /Review and settle/);
});

test('equal approvals expose withdrawal to the signer, remain reachable after changes, and allow counterpart confirmation', async (t) => {
  const s = snapshot(1000),
    calls = [],
    f = fixture(t, s, 'alice', async (id, command, args) => {
      calls.push({ command, args });
      return command === 'withdrawNetSettlement'
        ? 'approval'
        : { status: 'pending', id: 'approval' };
    });
  const plan = netSettlementPlan(s.expenses, 'a', 'b');
  f.open('recordNetSettlement', pair);
  assert.equal(f.doc.querySelector('form button').textContent, 'Approve offset');
  await f.submit();
  assert.equal(f.notifications.at(-1), 'Approval saved. Waiting for the other member.');
  s.ledger.netApprovals = [
    {
      id: 'approval',
      action: 'record',
      fromMemberId: 'a',
      toMemberId: 'b',
      approvedByUid: 'alice',
      plan,
    },
  ];
  assert.match(f.offer(), /Withdraw my approval/);
  assert.doesNotMatch(f.offer(), /Review and settle/);
  const other = netOffersMarkup(
    settlementGroups(s.expenses),
    s,
    { ...f.store, currentUser: { uid: 'bob' } },
    labels,
  );
  assert.match(other, /Review and settle/);
  assert.doesNotMatch(other, /Withdraw my approval/);
  s.expenses.pop();
  assert.match(f.offer(), /Withdraw my approval/);
  f.open('withdrawNetSettlement', 'approval');
  await f.submit();
  assert.deepEqual(calls.at(-1), {
    command: 'withdrawNetSettlement',
    args: [{ approvalId: 'approval' }],
  });
});

test('reversal journal permissions follow net recipient or both parties, and confirm references the whole batch', async (t) => {
  const s = snapshot(),
    calls = [],
    f = fixture(t, s, 'bob', async (...args) => {
      calls.push(args);
      return { status: 'completed', id: 'reversed' };
    });
  const group = journal(netSettlementPlan(s.expenses, 'a', 'b'));
  s.payments = group.entries;
  for (const entry of group.entries)
    applyPayment(
      s.expenses.find((e) => e.id === entry.expenseId),
      entry,
    );
  assert.match(netJournalMarkup(group, s, 'bob', labels), /Reverse net settlement/);
  assert.doesNotMatch(netJournalMarkup(group, s, 'alice', labels), /data-net-command/);
  assert.doesNotMatch(
    netJournalMarkup({ ...group, reversedBy: 'done' }, s, 'owner', labels),
    /data-net-command/,
  );
  const equal = { ...group, amountCents: 0 };
  s.ledger.netApprovals = [
    { id: 'approval', action: 'reverse', batchId: 'batch', approvedByUid: 'alice' },
  ];
  assert.match(netJournalMarkup(equal, s, 'alice', labels), /Withdraw my approval/);
  assert.match(netJournalMarkup(equal, s, 'bob', labels), /Reverse net settlement/);
  f.open('reverseNetSettlement', 'batch');
  assert.match(f.doc.body.textContent, /Alice → Bob · 2026-11-09/);
  assert.match(f.doc.body.textContent, /Actual transfer: \$20.00/);
  assert.match(f.doc.body.textContent, /Alice owes Bob changes from \$0\.00 to \$30\.00/);
  assert.match(f.doc.body.textContent, /Bob owes Alice changes from \$0\.00 to \$10\.00/);
  await f.submit();
  assert.deepEqual(calls[0].slice(0, 3), [
    s.ledger.id,
    'reverseNetSettlement',
    [{ batchId: 'batch' }],
  ]);
  assert.equal(f.notifications.at(-1), 'Both debts have been restored.');
});

test('checking a lost reversal response does not project a second reversal', async (t) => {
  const s = snapshot(1000);
  const group = journal(netSettlementPlan(s.expenses, 'a', 'b'));
  s.payments = group.entries;
  for (const entry of group.entries)
    applyPayment(
      s.expenses.find((e) => e.id === entry.expenseId),
      entry,
    );
  const calls = [];
  const f = fixture(t, s, 'owner', async (...args) => {
    calls.push(structuredClone(args));
    if (calls.length === 1) throw new Error('connection closed');
    return { status: 'completed', id: 'reversed' };
  });
  f.open('reverseNetSettlement', 'batch');
  assert.match(f.doc.body.textContent, /Alice ↔ Bob · 2026-11-09/);
  assert.match(f.doc.body.textContent, /Bob owes Alice changes from \$0\.00 to \$10\.00/);
  await f.submit();
  for (const entry of s.payments) {
    applyPayment(
      s.expenses.find((e) => e.id === entry.expenseId),
      entry,
      -1,
    );
    entry.reversedBy = 'reversed';
  }
  f.open('reverseNetSettlement', 'batch');
  assert.match(f.doc.body.textContent, /Reversed net settlement/);
  assert.doesNotMatch(f.doc.body.textContent, /changes from/);
  assert.equal(f.doc.querySelector('form button').textContent, 'Check previous operation');
  await f.submit();
  assert.deepEqual(calls[1], calls[0]);
});

test('a lost response remains reachable without outstanding debts and replays the same original key and amounts', async (t) => {
  const s = snapshot(),
    calls = [],
    f = fixture(t, s, 'bob', async (...args) => {
      calls.push(structuredClone(args));
      if (calls.length === 1) throw new Error('connection closed');
      return { status: 'completed', id: 'batch' };
    });
  f.open('recordNetSettlement', pair);
  await f.submit();
  assert.match(f.doc.querySelector('#form-error').textContent, /connection closed/);
  s.expenses = [];
  assert.match(f.offer(), /Check previous operation/);
  assert.equal(netOffersMarkup([], s, { ...f.store, currentUser: { uid: 'alice' } }, labels), '');
  f.open('recordNetSettlement', pair);
  assert.equal(f.doc.querySelector('form button').textContent, 'Check previous operation');
  await f.submit();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(f.offer(), '');
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

for (const outcome of ['success', 'error']) {
  test(`a late settlement ${outcome} leaves a newer ledger and its submitting dialog alone`, async (t) => {
    const s = snapshot(),
      first = deferred(),
      second = deferred(),
      sent = [];
    const f = fixture(t, s, 'bob', (id) => {
      sent.push(id);
      return id === s.ledger.id ? first.promise : second.promise;
    });
    f.open('recordNetSettlement', pair);
    const oldForm = f.doc.querySelector('form'),
      oldSave = f.submit(oldForm);
    await f.context.selectLedger(f.other.ledger.id);
    f.open('recordNetSettlement', pair);
    const currentForm = f.doc.querySelector('form'),
      currentSave = f.submit(currentForm);
    const picker = f.doc.querySelector('#language-picker');
    assert.equal(picker.disabled, true);
    f.submit(oldForm);
    if (outcome === 'success') first.resolve({ status: 'completed', id: 'first' });
    else first.reject(new Error('old write result uncertain'));
    await oldSave;
    assert.deepEqual(sent, [s.ledger.id, f.other.ledger.id]);
    assert.equal(f.state.snapshot, f.other);
    assert.equal(currentForm.closest('dialog').open, true);
    assert.equal(currentForm.querySelector('#form-error').hidden, true);
    assert.equal(picker.disabled, true);
    assert.deepEqual(f.notifications, []);
    second.resolve({ status: 'completed', id: 'second' });
    await currentSave;
    assert.equal(picker.disabled, false);
    assert.equal(f.doc.querySelector('dialog').open, false);
    assert.deepEqual(f.notifications, ['Both debts have been settled.']);
    if (outcome === 'error') assert.match(f.offer(), /Check previous operation/);
  });
}

test('a same-ledger replacement opened during settlement refresh keeps its form and current snapshot', async (t) => {
  const s = snapshot(),
    read = deferred(),
    started = deferred();
  const f = fixture(t, s, 'bob', async () => ({ status: 'completed', id: 'batch' }));
  f.store.loadLedger = () => {
    started.resolve();
    return read.promise;
  };
  f.open('recordNetSettlement', pair);
  const saving = f.submit();
  await started.promise;
  assert.equal(f.doc.querySelector('dialog').open, false);
  f.context.openDialog('New dialog', '<form><input name="draft" value="in progress"></form>');
  read.resolve({ ...s, expenses: [] });
  await saving;
  assert.equal(f.state.snapshot, s);
  assert.equal(f.doc.querySelector('dialog').open, true);
  assert.equal(f.doc.querySelector('[name=draft]').value, 'in progress');
  assert.deepEqual(f.notifications, []);
});
