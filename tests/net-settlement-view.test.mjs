import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  netOffersMarkup,
  netJournalMarkup,
  openNetSettlement,
} from '../public/scripts/net-settlement-view.mjs';
import { netSettlementPlan } from '../public/scripts/net-settlement.mjs';
import { paymentGroups, settlementGroups } from '../public/scripts/settlement-plans.mjs';
import { getLanguage, setLanguage } from '../public/scripts/i18n.mjs';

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
function fixture(t, s, uid, send) {
  const dom = new JSDOM('<main></main>', { url: 'https://example.invalid' });
  const doc = dom.window.document,
    previous = Object.getOwnPropertyDescriptor(globalThis, 'document'),
    language = getLanguage();
  setLanguage('en');
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
  t.after(() => {
    dom.window.close();
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
    setLanguage(language);
  });
  const store = { mode: 'api', currentUser: { uid }, saveDraftCommand: send };
  let completion, result;
  const options = {
    snapshot: s,
    store,
    ...labels,
    errorSlot: () => '',
    openDialog: (title, inner) => {
      doc.body.innerHTML = inner;
    },
    submitForm: (event, run) => {
      event.preventDefault();
      completion = run();
    },
    finishSave: (message, ledgerId) => {
      result = { message, ledgerId };
    },
  };
  return {
    doc,
    store,
    offer: () => netOffersMarkup(settlementGroups(s.expenses), s, store, labels),
    open: (command, subject) => openNetSettlement(command, subject, options),
    submit: () => {
      doc.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      return completion;
    },
    get result() {
      return result;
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
  assert.equal(f.doc.querySelector('button').textContent, 'Confirm the transfer was received');
  await f.submit();
  assert.deepEqual(calls[0].slice(0, 3), [
    s.ledger.id,
    'recordNetSettlement',
    [netSettlementPlan(s.expenses, 'a', 'b')],
  ]);
  assert.equal(f.result.message, 'Both debts have been settled.');
  s.ledger.status = 'archived';
  assert.doesNotMatch(f.offer(), /Review and settle/);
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
  assert.equal(f.doc.querySelector('button').textContent, 'Approve offset');
  await f.submit();
  assert.equal(f.result.message, 'Approval saved. Waiting for the other member.');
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
  assert.match(f.doc.body.textContent, /Actual transfer: \$20.00/);
  await f.submit();
  assert.deepEqual(calls[0].slice(0, 3), [
    s.ledger.id,
    'reverseNetSettlement',
    [{ batchId: 'batch' }],
  ]);
  assert.equal(f.result.message, 'Both debts have been restored.');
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
  await assert.rejects(f.submit(), /connection closed/);
  s.expenses = [];
  assert.match(f.offer(), /Check previous operation/);
  assert.equal(netOffersMarkup([], s, { ...f.store, currentUser: { uid: 'alice' } }, labels), '');
  f.open('recordNetSettlement', pair);
  assert.equal(f.doc.querySelector('button').textContent, 'Check previous operation');
  await f.submit();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(f.offer(), '');
});
