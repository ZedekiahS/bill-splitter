import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { openExpenseEditor } from '../public/scripts/expense-entry.mjs';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { registerMessages } from '../public/scripts/i18n.mjs';
import { fxDetailsMarkup } from '../public/scripts/expense-fx.mjs';
import { historyMarkup } from '../public/scripts/expense-history-view.mjs';
import messages from '../public/scripts/app-messages.mjs';
registerMessages(messages);

const originals = Object.fromEntries(
  ['document', 'FormData', 'Event'].map((k) => [k, globalThis[k]]),
);
let dom;
afterEach(() => {
  dom?.window.close();
  for (const [k, v] of Object.entries(originals))
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
});
const tick = () => new Promise((r) => setTimeout(r, 15));
async function fixture(overrides = {}) {
  const state = {
      ledgers: {},
      members: {},
      expenses: {},
      payments: {},
      templates: {},
      occurrences: {},
      invites: {},
      claims: {},
    },
    user = { uid: 'owner-user', displayName: 'Owner' };
  const store = createStateStore({
    user,
    read: () => state,
    mutate: (fn) => fn(state, user, '2026-11-07T12:00:00Z'),
  });
  const id = await store.createLedger({ title: 'Recovery', currency: 'CNY' }),
    other = await store.addMember(id, 'Alice');
  const group = await store.saveParticipantGroup(id, {
    name: 'Dinner',
    memberIds: ['owner', other],
  });
  let draft = null;
  const saved = [],
    errors = [],
    saveOptions = [];
  async function open(record = null, options = {}) {
    dom?.window.close();
    dom = new JSDOM('<div id="dialog-title"></div><main></main>', { url: 'http://localhost' });
    for (const k of Object.keys(originals)) globalThis[k] = dom.window[k];
    const editor = openExpenseEditor(
      {
        snapshot: await store.loadLedger(id),
        user,
        isOwner: true,
        today: '2026-11-07',
        openDialog: (_title, html) => (document.querySelector('main').innerHTML = html),
        errorSlot: () => '<p id="form-error" hidden></p>',
        formError: (e) => errors.push(e),
        submitForm: (event, cb) => {
          event.preventDefault();
          return cb(new FormData(event.target)).catch((e) => errors.push(e));
        },
        onSave: async (payload, options) => {
          saved.push(payload);
          saveOptions.push(options);
        },
        onAddMember: async (name) => {
          const mid = await store.addMember(id, name);
          return (await store.loadLedger(id)).members.find((m) => m.id === mid);
        },
        onAddMembers: (entries) => store.addMembers(id, entries),
        onLoadDirectory: () => store.loadLedger(id),
        onSaveGroup: (payload, gid) => store.saveParticipantGroup(id, payload, gid),
        onDeleteGroup: (gid, version) => store.deleteParticipantGroup(id, gid, version),
        draft: {
          key: 'draft',
          scope: 'owner',
          record,
          store: {
            put: async (value) => {
              draft = structuredClone({ ...value, revision: 'rev' });
              return draft;
            },
            remove: async () => {
              draft = null;
            },
          },
        },
        ...overrides,
      },
      options,
    );
    return editor;
  }
  const $ = (s) => document.querySelector(s);
  const input = (selector, value) => {
    const el = $(selector);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const click = async (selector) => {
    $(selector).click();
    await tick();
  };
  const chooseGroup = async () => {
    if ($('#entry-member-add').hidden) await click('#entry-member-toggle');
    $('#saved-group-tools').open = true;
    await tick();
    $('#participant-group-picker').value = group.id;
    $('#participant-group-picker').dispatchEvent(new Event('change', { bubbles: true }));
    $('.group-edit').open = true;
  };
  return {
    state,
    store,
    id,
    other,
    group,
    open,
    $,
    input,
    click,
    chooseGroup,
    saved,
    saveOptions,
    errors,
    get draft() {
      return draft;
    },
  };
}

function changeField(f, name, value) {
  const field = f.$(`[name="${name}"]`);
  field.value = value;
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

test('foreign purchase uses the expense date and splits the rounded ledger amount', async () => {
  const requested = [];
  const f = await fixture({
    lookupExchangeRate: async (args) => {
      requested.push(args);
      return { rate: '7.125', rateDate: '2026-11-06', source: 'ECB' };
    },
  });
  await f.open();
  f.input('[name="title"]', 'Breakfast');
  changeField(f, 'fxCurrency', 'USD');
  await tick();
  f.input('[name="fxOriginal"]', '1.00');
  assert.deepEqual(requested, [{ date: '2026-11-07', from: 'USD', to: 'CNY' }]);
  assert.match(f.$('[data-fx-status]').textContent, /2026-11-06/);
  assert.equal(f.$('[name="amount"]').value, '7.13');
  assert.equal(f.$('[name="amount"]').readOnly, true);
  await f.click('button.primary[type=submit]');
  assert.deepEqual(f.errors, []);
  const bill = f.saved[0];
  assert.equal(bill.amountCents, 713);
  assert.equal(
    Object.values(bill.shares).reduce((a, b) => a + b, 0),
    713,
  );
  assert.deepEqual(bill.fx, {
    currency: 'USD',
    originalAmountCents: 100,
    rate: '7.125',
    rateDate: '2026-11-06',
    source: 'ECB',
  });
});

test('lost expense response replays the original key and amount across a late quote and draft reopen', async () => {
  const lookups = [],
    calls = [],
    committed = new Map();
  const f = await fixture({
    api: true,
    lookupExchangeRate: () => new Promise((resolve, reject) => lookups.push({ resolve, reject })),
    onSave: async (payload, settings) => {
      const key = settings.draftRequestKey;
      calls.push({ key, payload: structuredClone(payload) });
      if (!committed.has(key)) committed.set(key, await f.store.addExpense(f.id, payload));
      if (calls.length === 1) throw new Error('response lost after commit');
      await settings.draftCommitted();
    },
  });
  const editor = await f.open();
  f.input('[name="title"]', 'Breakfast');
  changeField(f, 'fxCurrency', 'USD');
  lookups[0].reject(new Error('offline'));
  await tick();
  f.input('[name="fxOriginal"]', '10.00');
  f.input('[name="fxRate"]', '7');
  await f.click('[data-fx-lookup]');
  await f.click('button.primary[type=submit]');
  assert.equal(calls.length, 1);
  assert.equal(f.errors.at(-1).message, 'response lost after commit');
  lookups[1].resolve({ rate: '7.2', rateDate: '2026-11-06', source: 'ECB' });
  await tick();
  assert.equal(f.$('[name="fxRate"]').value, '7');
  assert.match(f.$('[data-pending-expense]').textContent, /70\.00/);
  assert.equal(f.$('.entry-layout').hidden, true);
  await editor.flush();
  await f.open(f.draft);
  assert.equal(f.$('[name="verifyExpense"]').hidden, false);
  await f.click('[name="verifyExpense"]');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(f.draft, null);
  const { expenses } = await f.store.loadLedger(f.id);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].amountCents, 7000);
  assert.equal(expenses[0].fx.source, 'manual');
});

test('definitive rejection unlocks the draft and allows a corrected expense command', async () => {
  const calls = [];
  const f = await fixture({
    api: true,
    onSave: async (payload, settings) => {
      calls.push({ payload, key: settings.draftRequestKey });
      if (calls.length === 1) throw Object.assign(new Error('invalid expense'), { status: 400 });
    },
  });
  await f.open();
  f.input('[name="title"]', 'Lunch');
  f.input('[name="amount"]', '6');
  await f.click('button.primary[type=submit]');
  assert.equal(f.draft.attempt, null);
  assert.equal(f.$('.entry-layout').hidden, false);
  f.input('[name="amount"]', '8');
  await f.click('button.primary[type=submit]');
  assert.equal(calls[1].payload.amountCents, 800);
  assert.notEqual(calls[1].key, calls[0].key);
});

test('an existing signature-only draft verifies its submitted amount before accepting edited form values', async () => {
  const f = await fixture({ api: true });
  const editor = await f.open();
  f.input('[name="title"]', 'Coffee');
  f.input('[name="amount"]', '10');
  await editor.flush();
  const record = structuredClone(f.draft);
  const payload = {
    title: 'Coffee',
    date: '2026-11-07',
    amountCents: 900,
    payerMemberId: 'owner',
    shares: { owner: 900 },
    items: [],
    receipts: [],
    note: '',
    category: 'uncategorized',
  };
  record.attempt = {
    key: 'existing-request-id',
    signature: JSON.stringify([null, null, null, payload]),
  };
  await f.open(record);
  await f.click('[name="verifyExpense"]');
  assert.deepEqual(f.saved[0], payload);
  assert.equal(f.saveOptions[0].draftRequestKey, 'existing-request-id');
});

test('manual quote and original amount survive draft recovery and late lookups for another date', async () => {
  const pending = [];
  const f = await fixture({
    lookupExchangeRate: (args) =>
      new Promise((resolve, reject) => pending.push({ args, resolve, reject })),
  });
  const editor = await f.open();
  f.input('[name="title"]', 'Dinner');
  changeField(f, 'fxCurrency', 'EUR');
  changeField(f, 'date', '2026-11-09');
  pending[1].reject(new Error('offline'));
  await tick();
  assert.match(f.$('[data-fx-status]').textContent, /请手动填写/);
  f.input('[name="fxOriginal"]', '12');
  f.input('[name="fxRate"]', '8');
  pending[0].resolve({ rate: '9', rateDate: '2026-11-06', source: 'ECB' });
  await tick();
  assert.equal(f.$('[name="amount"]').value, '96.00');
  await editor.flush();
  await f.open(f.draft);
  await tick();
  assert.equal(pending.length, 2);
  assert.equal(f.$('[name="fxCurrency"]').value, 'EUR');
  assert.equal(f.$('[name="fxRate"]').value, '8');
  await f.click('button.primary[type=submit]');
  assert.deepEqual(f.saved[0].fx, {
    currency: 'EUR',
    originalAmountCents: 1200,
    rate: '8',
    rateDate: '2026-11-09',
    source: 'manual',
  });
});

test('editing a settled pre-change receipt keeps the original diner order and penny allocation', async () => {
  const f = await fixture();
  const initial = {
    id: 'old',
    title: 'Dinner',
    date: '2026-11-06',
    amountCents: 12620,
    version: 2,
    payerMemberId: 'owner',
    shares: { owner: 6309, [f.other]: 6311 },
    items: [{ title: 'Food', amountCents: 10975, memberIds: [f.other, 'owner'] }],
    adjustments: [{ kind: 'tip', mode: 'proportional', amountCents: 1645 }],
    repaid: { [f.other]: 6311 },
    receipts: [],
  };
  await f.open(null, { expenseId: initial.id, initial });
  f.input('[name="note"]', 'Receipt verified');
  f.input('[name="changeReason"]', 'Add note');
  await f.click('button.primary[type=submit]');
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.saved[0].items, initial.items);
  assert.deepEqual(f.saved[0].shares, initial.shares);
});

test('foreign itemized purchases require item amounts to match the converted total', async () => {
  const f = await fixture({
    lookupExchangeRate: async () => ({ rate: '7', rateDate: '2026-11-06', source: 'ECB' }),
  });
  await f.open();
  f.input('[name="title"]', 'Itemized');
  changeField(f, 'fxCurrency', 'USD');
  await tick();
  f.input('[name="fxOriginal"]', '2');
  await f.click('[data-split="items"]');
  f.input('[data-item-title]', 'Coffee');
  f.input('[data-item-amount]', '13');
  await f.click('button.primary[type=submit]');
  assert.equal(f.saved.length, 0);
  assert.match(String(f.errors.at(-1)), /条目合计/);
  f.input('[data-item-amount]', '14');
  await f.click('button.primary[type=submit]');
  assert.equal(f.saved[0].amountCents, 1400);
  assert.equal(f.saved[0].items[0].amountCents, 1400);
});

test('metadata correction keeps booked FX and templates carry only the ledger amount', async () => {
  const f = await fixture({
    lookupExchangeRate: () => assert.fail('posted FX should never fetch another rate'),
  });
  const fx = {
    currency: 'GBP',
    originalAmountCents: 200,
    rate: '9',
    rateDate: '2026-11-06',
    source: 'manual',
  };
  const initial = {
    id: 'a',
    title: 'Ticket',
    date: '2026-11-06',
    amountCents: 1800,
    fx,
    payerMemberId: 'owner',
    shares: { owner: 900, [f.other]: 900 },
    items: [],
    receipts: [],
    repaid: {},
    version: 1,
  };
  await f.open(null, { expenseId: 'a', initial });
  assert.equal(f.$('[name="fxCurrency"]'), null);
  assert.equal(f.$('[name="date"]').readOnly, true);
  f.input('[name="note"]', 'Receipt verified');
  f.input('[name="changeReason"]', 'Add note');
  await f.click('button.primary[type=submit]');
  assert.deepEqual(f.saved[0].fx, fx);
  assert.equal(f.saved[0].date, initial.date);
  await f.open(null, { templateMode: true, sourceExpenseId: 'a', initial });
  assert.equal(f.$('[name="fxCurrency"]'), null);
  await f.click('button.primary[type=submit]');
  assert.equal(f.saved[1].amountCents, 1800);
  assert.equal(f.saved[1].fx, undefined);
  const history = historyMarkup(
    {
      ledger: { currency: 'CNY' },
      members: [],
      expenses: [{ ...initial, history: [{ type: 'created', after: initial }] }],
    },
    initial.id,
  );
  assert.ok(history.includes(fxDetailsMarkup(initial, 'CNY')));
  assert.match(history, /1 GBP = 9 CNY/);
});

test('switching back to the ledger currency restores the manual ledger amount and removes FX from the bill', async () => {
  const f = await fixture({
    lookupExchangeRate: async () => ({ rate: '5', rateDate: '2026-11-06', source: 'ECB' }),
  });
  await f.open();
  f.input('[name="amount"]', '12.34');
  f.input('[name="title"]', 'Lunch');
  // A native currency select dispatches input before change.
  f.input('[name="fxCurrency"]', 'CAD');
  changeField(f, 'fxCurrency', 'CAD');
  await tick();
  f.input('[name="fxOriginal"]', '2');
  assert.equal(f.$('[name="amount"]').value, '10.00');
  changeField(f, 'fxCurrency', 'CNY');
  assert.equal(f.$('[name="amount"]').value, '12.34');
  assert.equal(f.$('[name="amount"]').readOnly, false);
  await f.click('button.primary[type=submit]');
  assert.equal(f.saved[0].amountCents, 1234);
  assert.equal(f.saved[0].fx, undefined);
});

test('an occurrence uses its own date and retains fractional shares and existing receipt drafts', async () => {
  const requested = [];
  const f = await fixture({
    lookupExchangeRate: async (args) => {
      requested.push(args);
      return { rate: '5', rateDate: '2026-11-10', source: 'ECB' };
    },
  });
  const initial = {
    id: 'weekly',
    title: 'Weekly',
    amountCents: 2000,
    payerMemberId: 'owner',
    shares: { owner: 1000, [f.other]: 1000 },
  };
  const editor = await f.open(null, { initial, occurrence: { date: '2026-11-10' } });
  changeField(f, 'fxCurrency', 'SGD');
  await tick();
  f.input('[name="fxOriginal"]', '4.00');
  await f.click('[data-split="percent"]');
  f.input('[data-percent="owner"]', '25');
  await editor.flush();
  const record = structuredClone(f.draft);
  record.form.receipts = [{ id: 'receipt-a', name: 'Invoice.pdf', mime: 'application/pdf' }];
  await f.open(record, record.options);
  await f.click('button.primary[type=submit]');
  const bill = f.saved[0];
  assert.deepEqual(requested, [{ date: '2026-11-10', from: 'SGD', to: 'CNY' }]);
  assert.deepEqual(bill.shares, { owner: 500, [f.other]: 1500 });
  assert.equal(bill.sourceDate, '2026-11-10');
  assert.equal(bill.receipts[0].id, 'receipt-a');
  assert.equal(bill.fx.originalAmountCents, 400);
});

test('a shared expense can be saved with the split controls collapsed and the preview visible', async () => {
  const f = await fixture();
  await f.open();
  const method = f.$('.entry-split-method');
  assert.equal(method.open, false);
  assert.match(method.querySelector('summary').textContent, /均分/);
  assert.equal(method.contains(f.$('[name="participant"]')), false);
  assert.equal(f.$('.entry-preview').hidden, false);
  f.input('[name="amount"]', '10');
  f.input('[name="title"]', 'Lunch');
  await f.click('button.primary[type="submit"]');
  assert.deepEqual(f.saved[0]?.shares, { owner: 500, [f.other]: 500 });
  assert.equal(f.saved[0].payerMemberId, 'owner');
});

test('the compact preview follows the payer and clears invalid or joint-payer amounts', async () => {
  const f = await fixture();
  await f.open();
  const summary = f.$('.entry-save-summary');
  f.input('[name="amount"]', '100');
  assert.equal(summary.textContent, '2 人 · 垫付人待收 ¥50.00');
  await f.click('[name="participant"][value="owner"]');
  assert.equal(summary.textContent, '1 人 · 垫付人待收 ¥100.00');
  changeField(f, 'payer', f.other);
  assert.equal(summary.textContent, '1 人 · 垫付人待收 ¥0.00');
  await f.click('[data-joint-toggle]');
  assert.equal(summary.textContent, '');
  assert.doesNotMatch(f.$('#split-preview').textContent, /待收回/);
  await f.click('[data-joint-toggle]');
  assert.equal(summary.textContent, '1 人 · 垫付人待收 ¥0.00');
  f.input('[name="amount"]', 'bad');
  assert.equal(summary.textContent, '');
});

test('manual total and exact shares survive item mode, a draft reopen and switching back', async () => {
  const f = await fixture();
  let editor = await f.open();
  f.input('[name="amount"]', '100');
  f.input('[name="title"]', 'Dinner');
  await f.click('.entry-split-method summary');
  assert.equal(f.$('.entry-split-method').open, true);
  await f.click('[data-split="amount"]');
  assert.match(f.$('.entry-split-method summary').textContent, /按金额/);
  f.input('[data-share-amount="owner"]', '60');
  f.input(`[data-share-amount="${f.other}"]`, '40');
  await f.click('[data-split="items"]');
  await editor.flush();
  editor = await f.open(f.draft);
  assert.equal(f.$('.entry-split-method').open, true);
  assert.match(f.$('.entry-split-method summary').textContent, /逐项分摊/);
  await f.click('[data-split="amount"]');
  assert.equal(f.$('[name="amount"]').value, '100');
  await f.click('.entry-split-method summary');
  assert.equal(f.$('.entry-split-method').open, false);
  assert.equal(f.$('#amount-fields').hidden, false);
  assert.equal(f.$('[data-share-amount="owner"]').value, '60');
  assert.equal(f.$(`[data-share-amount="${f.other}"]`).value, '40');
  await f.click('[type="submit"]');
  assert.equal(f.saved[0]?.amountCents, 10000);
});

test('unassigned item participant survives modes and draft recovery until explicitly resolved', async () => {
  const f = await fixture();
  let editor = await f.open();
  f.input('[name="title"]', 'Dinner');
  await f.click('[data-split="items"]');
  f.input('[data-item-title]', 'Meal');
  f.input('[data-item-amount]', '100');
  await f.click('#entry-member-toggle');
  assert.equal(f.$('.participant-fieldset').hidden, false);
  assert.equal(f.$('.participant-selection').hidden, true);
  f.input('[name="inlineMemberName"]', 'New guest');
  await f.click('#entry-add-member');
  await f.click('[data-split="equal"]');
  await editor.flush();
  editor = await f.open(f.draft);
  await f.click('[data-split="items"]');
  assert.equal(f.$('#entry-member-add').hidden, false);
  assert.equal(f.$('#item-member-picker').hidden, false);
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 0);
  assert.match(f.errors.at(-1)?.message || '', /选择参与条目/);
  await f.click('#item-assignment-skip');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 1);
});

test('existing group edits survive mode changes, collapse, draft reopen and block saving the bill', async () => {
  const f = await fixture();
  let editor = await f.open();
  f.input('[name="title"]', 'Meal');
  f.input('[name="amount"]', '100');
  await f.chooseGroup();
  f.input('#edit-group-name', 'Friday dinner');
  await f.click(`[data-edit-group-member][value="${f.other}"]`);
  await f.click('[data-split="percent"]');
  assert.equal(f.$('#edit-group-name').value, 'Friday dinner');
  f.$('#saved-group-tools').open = false;
  await tick();
  f.$('#saved-group-tools').open = true;
  await tick();
  assert.equal(f.$('#edit-group-name').value, 'Friday dinner');
  assert.equal(f.$(`[data-edit-group-member][value="${f.other}"]`).checked, false);
  await editor.flush();
  editor = await f.open(f.draft);
  await f.chooseGroup();
  assert.equal(f.$('#edit-group-name').value, 'Friday dinner');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 0);
  assert.equal(f.$('#participant-tools-error').hidden, false);
  await f.click('[data-member-tool="update-group"]');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 1);
  const group = (await f.store.loadLedger(f.id)).participantGroups[0];
  assert.equal(group.name, 'Friday dinner');
  assert.deepEqual(group.memberIds, ['owner']);
});

test('renaming a group retains its inactive members and applying it selects only active members', async () => {
  const f = await fixture();
  await f.store.setMemberStatus(f.id, f.other, 'inactive');
  await f.open();
  await f.chooseGroup();
  f.input('#edit-group-name', 'Friday dinner');
  await f.click('[data-member-tool="update-group"]');
  assert.deepEqual((await f.store.loadLedger(f.id)).participantGroups[0].memberIds, [
    'owner',
    f.other,
  ]);
  await f.click('[data-member-tool="apply-group"]');
  assert.deepEqual(
    [...document.querySelectorAll('[name="participant"]:checked')].map((e) => e.value),
    ['owner'],
  );
  await f.store.setMemberStatus(f.id, f.other, 'active');
  await f.click('[data-member-tool="refresh-groups"]');
  await f.click('[data-member-tool="apply-group"]');
  assert.equal(document.querySelectorAll('[name="participant"]:checked').length, 2);
});

test('remote group edits require reviewing the new definition while keeping local edits', async () => {
  const f = await fixture();
  await f.open();
  await f.chooseGroup();
  f.input('#edit-group-name', 'My dinner');
  const remote = createStateStore({
    user: { uid: 'owner-user' },
    read: () => f.state,
    mutate: (fn) => fn(f.state, { uid: 'owner-user' }, '2026-11-07T13:00:00Z'),
  });
  await remote.saveParticipantGroup(
    f.id,
    { name: 'Remote dinner', memberIds: ['owner'], expectedVersion: 1 },
    f.group.id,
  );
  await f.click('[data-member-tool="update-group"]');
  assert.equal(f.$('#edit-group-name').value, 'My dinner');
  assert.equal((await f.store.loadLedger(f.id)).participantGroups[0].name, 'Remote dinner');
  assert.match(f.$('#participant-group-review').textContent, /Remote dinner/);
  await f.click('[data-member-tool="review-group-edit"]');
  await f.click('[data-member-tool="update-group"]');
  const group = (await f.store.loadLedger(f.id)).participantGroups[0];
  assert.equal(group.name, 'My dinner');
  assert.equal(group.version, 3);
});

test('switching groups preserves each edit, and explicitly discarding lets the expense save', async () => {
  const f = await fixture();
  const other = await f.store.saveParticipantGroup(f.id, { name: 'Lunch', memberIds: ['owner'] });
  await f.open();
  f.input('[name="title"]', 'Meal');
  f.input('[name="amount"]', '100');
  await f.chooseGroup();
  f.input('#edit-group-name', 'My dinner');
  f.$('#participant-group-picker').value = other.id;
  f.$('#participant-group-picker').dispatchEvent(new Event('change', { bubbles: true }));
  f.input('#edit-group-name', 'My lunch');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 0);
  assert.equal(f.$('#edit-group-name').value, 'My dinner');
  await f.click('[data-member-tool="discard-group-edit"]');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 0);
  assert.equal(f.$('#edit-group-name').value, 'My lunch');
  await f.click('[data-member-tool="discard-group-edit"]');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 1);
});

test('deleted remote group retains its local draft and allows explicit discard', async () => {
  const f = await fixture();
  await f.open();
  f.input('[name="title"]', 'Meal');
  f.input('[name="amount"]', '100');
  await f.chooseGroup();
  f.input('#edit-group-name', 'Keep this draft');
  await f.store.deleteParticipantGroup(f.id, f.group.id, 1);
  await f.click('[data-member-tool="refresh-groups"]');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 0);
  assert.match(f.$('#participant-group-review').textContent, /Keep this draft/);
  await f.click('[data-member-tool="discard-group-edit"]');
  await f.click('[type="submit"]');
  assert.equal(f.saved.length, 1);
});

for (const resolution of ['discard', 'review'])
  test(`reverting a conflicted name never adopts the remote version implicitly (${resolution})`, async () => {
    const f = await fixture();
    let editor = await f.open();
    await f.chooseGroup();
    f.input('#edit-group-name', 'Local dinner');
    const third = await f.store.addMember(f.id, 'Third');
    await f.store.saveParticipantGroup(
      f.id,
      { name: 'Remote dinner', memberIds: ['owner', f.other, third], expectedVersion: 1 },
      f.group.id,
    );
    await f.click('[data-member-tool="update-group"]');
    f.input('#edit-group-name', 'Dinner');
    await editor.flush();
    assert.equal(f.draft.form.participantTools.groupEdits[f.group.id]?.base.version, 1);
    editor = await f.open(f.draft);
    await f.chooseGroup();
    await f.click('[data-member-tool="update-group"]');
    let group = (await f.store.loadLedger(f.id)).participantGroups[0];
    assert.equal(group.version, 2);
    assert.ok(group.memberIds.includes(third));
    if (resolution === 'discard') {
      await f.click('[data-member-tool="discard-group-edit"]');
      assert.equal(f.$('#edit-group-name').value, 'Remote dinner');
      assert.equal(f.$(`[data-edit-group-member][value="${third}"]`).checked, true);
    } else {
      await f.click('[data-member-tool="review-group-edit"]');
      await f.click('[data-member-tool="update-group"]');
      group = (await f.store.loadLedger(f.id)).participantGroups[0];
      assert.equal(group.version, 3);
      assert.equal(group.name, 'Dinner');
      assert.deepEqual(group.memberIds, ['owner', f.other]);
    }
  });

test('direct update after remote deletion reports deletion and keeps the edit', async () => {
  const f = await fixture();
  await f.open();
  await f.chooseGroup();
  f.input('#edit-group-name', 'Keep me');
  await f.store.deleteParticipantGroup(f.id, f.group.id, 1);
  await f.click('[data-member-tool="update-group"]');
  assert.match(f.$('#participant-tools-error').textContent, /删除/);
  assert.match(f.$('#participant-group-review').textContent, /Keep me/);
  assert.ok(f.$('[data-member-tool="discard-group-edit"]'));
});

test('first exact-amount mode restores the manual total and initializes matching shares', async () => {
  const f = await fixture();
  await f.open();
  f.input('[name="title"]', 'Dinner');
  f.input('[name="amount"]', '200');
  await f.click('[data-split="items"]');
  f.input('[data-item-title]', 'Meal');
  f.input('[data-item-amount]', '100');
  await f.click('[data-split="amount"]');
  assert.equal(Number(f.$('[name="amount"]').value), 200);
  assert.equal(
    Number(f.$('[data-share-amount="owner"]').value) +
      Number(f.$(`[data-share-amount="${f.other}"]`).value),
    200,
  );
  await f.click('[type="submit"]');
  assert.equal(f.saved[0]?.amountCents, 20000);
});

for (const mode of ['equal', 'amount', 'percent'])
  test(`a complete item-only expense initializes ${mode} without losing total or participants`, async () => {
    const f = await fixture();
    let editor = await f.open();
    f.input('[name="title"]', 'Meal');
    await f.click('[data-split="items"]');
    f.input('[data-item-title]', 'Dinner');
    f.input('[data-item-amount]', '100');
    await f.click('[data-item-member][value="owner"]');
    await editor.flush();
    await f.open(f.draft);
    await f.click(`[data-split="${mode}"]`);
    assert.equal(Number(f.$('[name="amount"]').value), 100);
    assert.equal(f.$('[name="participant"][value="owner"]').checked, false);
    await f.click('[type="submit"]');
    assert.equal(f.saved[0]?.amountCents, 10000);
    assert.deepEqual(f.saved[0]?.shares, { [f.other]: 10000 });
  });

test('converted item total does not carry into the next expense', async () => {
  const f = await fixture();
  await f.open();
  f.input('[name="title"]', 'Dinner');
  await f.click('[data-split="items"]');
  f.input('[data-item-title]', 'Meal');
  f.input('[data-item-amount]', '100');
  await f.click('[data-split="amount"]');
  await f.click('[name="continueEntry"]');
  assert.equal(f.saved[0]?.amountCents, 10000);
  await f.open(null, f.saveOptions[0].nextEntry);
  assert.equal(f.$('[name="amount"]').value, '');
  assert.equal(f.$('[name="title"]').value, '');
  assert.ok(
    [...document.querySelectorAll('[data-share-amount]')].every((input) => input.value === ''),
  );
});

test('expense and item categories survive editor drafts and submit with itemized amounts', async () => {
  const f = await fixture();
  let editor = await f.open();
  f.input('[name="title"]', 'Dinner and parking');
  f.input('[name="category"]', 'food');
  await f.click('[data-split="items"]');
  f.input('[data-item-title]', 'Dinner');
  f.input('[data-item-amount]', '90');
  await f.click('#add-item');
  const rows = [...document.querySelectorAll('.item-row')];
  rows[1].querySelector('[data-item-title]').value = 'Parking';
  rows[1].querySelector('[data-item-amount]').value = '10';
  rows[1].querySelector('[data-item-category]').value = 'transport';
  rows[1].querySelector(`[data-item-member][value="${f.other}"]`).checked = false;
  await editor.flush();
  editor = await f.open(f.draft);
  assert.equal(f.$('[name="category"]').value, 'food');
  assert.equal(document.querySelectorAll('[data-item-category]')[1].value, 'transport');
  await f.click('[type="submit"]');
  assert.equal(f.saved[0].category, 'food');
  assert.equal(f.saved[0].items[1].category, 'transport');
  assert.equal(f.saved[0].amountCents, 10000);
  assert.equal(f.saved[0].shares.owner, 5500);
});

test('stale delete confirmation refreshes deleted group while retaining unsaved edits', async () => {
  const f = await fixture();
  await f.open();
  await f.chooseGroup();
  f.input('#edit-group-name', 'My changed name');
  await f.click('[data-member-tool="ask-delete-group"]');
  await f.store.deleteParticipantGroup(f.id, f.group.id, 1);
  await f.click('[data-member-tool="delete-group"]');
  assert.match(f.$('#participant-tools-error').textContent, /已删除/);
  assert.match(f.$('#participant-group-review').textContent, /My changed name/);
});
