import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { createDraftStore } from '../public/scripts/expense-drafts.mjs';
import { setLanguage } from '../public/scripts/i18n.mjs';
import { appSource, imports } from './app-source.mjs';

const html = await readFile(new URL('../public/app.html', import.meta.url), 'utf8');
const source = appSource.replace(/start\(\);\s*$/, '');
const keys = ['document', 'window', 'FormData', 'Event', 'CustomEvent', 'localStorage'],
  originals = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
let dom;
afterEach(() => {
  dom?.window.close();
  for (const [key, value] of Object.entries(originals))
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  setLanguage('zh-CN');
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};
async function leaveCreation(f, way) {
  if (way === 'hash') {
    const changed = new Promise((resolve) =>
      f.w.addEventListener('hashchange', resolve, { once: true }),
    );
    f.w.location.hash = 'expenses';
    await changed;
  } else if (way === 'popstate') {
    f.w.history.pushState(null, '', '?visit=temporary' + f.w.location.hash);
    const returned = new Promise((resolve) =>
      f.w.addEventListener('popstate', resolve, { once: true }),
    );
    f.w.history.back();
    await returned;
  } else {
    f.w.dispatchEvent(new f.w.PageTransitionEvent('pagehide', { persisted: true }));
    f.w.dispatchEvent(new f.w.PageTransitionEvent('pageshow', { persisted: true }));
  }
}
async function fixture(language = 'zh-CN') {
  dom = new JSDOM(html, { url: 'http://localhost/app.html#personal' });
  const w = dom.window;
  w.document
    .querySelector('.topbar-actions')
    .insertAdjacentHTML('beforeend', '<button data-action="ledger-options"></button>');
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
    this.querySelector('[autofocus]')?.focus();
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new w.Event('close'));
  };
  for (const key of keys) globalThis[key] = w[key];
  setLanguage(language);
  const user = { uid: 'self', displayName: 'Me' },
    state = {
      ledgers: {},
      members: {},
      expenses: {},
      payments: {},
      templates: {},
      occurrences: {},
      invites: {},
      claims: {},
    };
  const store = createStateStore({
    user,
    read: () => state,
    mutate: (fn) => fn(state, user, '2026-11-11T12:00:00Z'),
  });
  store.currentUser = user;
  store.mode = 'demo';
  const drafts = createDraftStore(new IDBFactory());
  const errors = [];
  const context = vm.createContext({
    ...imports,
    // Imported helpers run outside the VM. Bind history to the same window as the app.
    createOverlayHistory: (options) =>
      imports.createOverlayHistory({ ...options, browser: () => w }),
    translateError: (error) => {
      errors.push(error.stack);
      return imports.translateError(error);
    },
    createDraftStore: () => drafts,
    store,
    FormData: w.FormData,
    Event: w.Event,
    document: w.document,
    window: w,
    location: w.location,
    history: w.history,
    URL,
    URLSearchParams,
    setTimeout: w.setTimeout.bind(w),
    clearTimeout: w.clearTimeout.bind(w),
  });
  vm.runInContext(source, context);
  vm.runInContext('state.store=store;state.starting=false;', context);
  await vm.runInContext('loadData()', context);
  await tick();
  const $ = (selector) => w.document.querySelector(selector),
    run = (code) => vm.runInContext(code, context);
  const input = (selector, value) => {
    const el = $(selector);
    el.value = value;
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const click = async (selector) => {
    $(selector).click();
    await tick();
  };
  const wait = async (predicate) => {
    for (let i = 0; i < 150; i++) {
      if (await predicate()) return;
      await tick();
    }
    assert.fail('flow did not finish: ' + errors.join(' | '));
  };
  return { store, context, run, $, input, click, wait, drafts, w };
}

test('member controls confirm ownership transfer, leave the ledger and reopen a private departure statement', async () => {
  const f = await fixture('en'),
    ledger = await f.store.createLedger({ title: 'Household', currency: 'CNY' });
  const other = await f.store.addMember(ledger, 'Alex'),
    token = await f.store.createInvite(ledger, other);
  f.store.currentUser.uid = 'alex';
  await f.store.claimInvite(token);
  f.store.currentUser.uid = 'self';
  await f.store.approveClaim(token, 'alex');
  await f.store.addExpense(ledger, {
    date: '2026-11-10',
    title: 'Dinner',
    amountCents: 2400,
    payerMemberId: 'owner',
    shares: { [other]: 2400 },
  });
  await f.run("state.view='members';loadData()");
  await f.click('[data-action="transfer-ownership"]');
  assert.equal((await f.store.loadLedger(ledger)).ledger.ownerUid, 'self');
  f.$('[name="newOwner"]').value = other;
  await f.click('#action-dialog [type="submit"]');
  await f.wait(() => f.$('[data-action="leave-ledger"]'));
  assert.equal((await f.store.loadLedger(ledger)).ledger.ownerUid, 'alex');
  const addSharedTemplate = async (title) => {
    f.store.currentUser.uid = 'alex';
    try {
      await f.store.saveTemplate(ledger, {
        title,
        frequency: 'monthly',
        startDate: '2026-01-01',
        amountCents: 100,
        payerMemberId: other,
        shares: { owner: 100 },
      });
    } finally {
      f.store.currentUser.uid = 'self';
    }
  };
  await addSharedTemplate('Utility bill');
  await f.run('loadData()');
  await f.click('[data-action="leave-ledger"]');
  assert.match(f.$('#action-dialog').textContent, /ask the ledger owner to confirm/);
  assert.match(f.$('[data-exit-templates]').textContent, /pause.*Utility bill/);
  await addSharedTemplate('Broadband');
  await f.click('#action-dialog [type="submit"]');
  await f.wait(() => f.$('[data-exit-templates]')?.textContent.includes('Broadband'));
  assert.match(f.$('#form-error').textContent, /Review the updated list/);
  assert.equal((await f.store.listLedgers()).length, 1);
  await f.click('#action-dialog [type="submit"]');
  await f.wait(
    () =>
      f.$('#main-content').textContent.includes('No shared ledgers') || !f.run('state.snapshot'),
  );
  assert.deepEqual(await f.store.listLedgers(), []);
  await f.run('accountDialog()');
  await f.click('[data-action="departed-statements"]');
  await f.wait(() => f.$('[data-departures]')?.textContent.includes('Alex'));
  const text = f.$('[data-departures]').textContent;
  assert.match(text, /ask the ledger owner to confirm/);
  assert.match(text, /Household/);
  assert.match(text, /24\.00/);
  assert.doesNotMatch(text, /Dinner/);
});

test('reopening a committed correction with a lost response verifies before resolving version conflicts', async () => {
  const f = await fixture(),
    id = await f.store.createLedger({ title: 'Trip', currency: 'CNY' });
  const eid = await f.store.addExpense(id, {
    title: 'Lunch',
    amountCents: 600,
    payerMemberId: 'owner',
    shares: { owner: 600 },
    date: '2026-11-11',
  });
  const {
    expenses: [initial],
  } = await f.store.loadLedger(id);
  f.context.entryOptions = { expenseId: eid, initial };
  f.store.mode = 'api';
  const keys = [];
  f.store.saveDraftCommand = async (ledgerId, command, args, key) => {
    keys.push(key);
    if (keys.length === 1) {
      await f.store[command](ledgerId, ...args);
      throw new Error('response lost');
    }
    assert.equal(key, keys[0]);
  };
  await f.run('loadData()');
  await f.run('newExpense(entryOptions)');
  f.input('[name="changeReason"]', 'Receipt checked');
  f.input('[name="title"]', 'Updated lunch');
  await f.click('#expense-form .button.primary[type="submit"]');
  await f.wait(() => f.$('#expense-form').dataset.submitting === 'false');
  assert.equal((await f.store.loadLedger(id)).expenses[0].version, 2);
  f.run('closeDialog()');
  await f.run('newExpense(entryOptions)');
  assert.equal(f.$('[name="verifyExpense"]')?.hidden, false);
  await f.click('[name="verifyExpense"]');
  await f.wait(() => !f.$('#action-dialog').open);
  assert.equal(keys.length, 2);
  const {
    expenses: [bill],
  } = await f.store.loadLedger(id);
  assert.equal(bill.version, 2);
  assert.equal(bill.title, 'Updated lunch');
});

for (const storageAllowed of [true, false])
  test(`an expense submitted without IndexedDB survives dialog reopening, session storage=${storageAllowed}`, async (t) => {
    const f = await fixture(),
      id = await f.store.createLedger({ title: 'No IndexedDB', currency: 'CNY' });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        if (!storageAllowed) throw new Error('Storage blocked');
        return f.w.sessionStorage;
      },
    });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor);
      else delete globalThis.sessionStorage;
    });
    f.store.mode = 'api';
    f.drafts.get = async () => {
      throw new Error('IndexedDB blocked');
    };
    const calls = [];
    f.store.saveDraftCommand = async (ledgerId, command, args, key) => {
      calls.push({ args: structuredClone(args), key });
      if (calls.length === 1) {
        await f.store[command](ledgerId, ...args);
        throw new Error('Response lost');
      }
      assert.deepEqual(calls[1], calls[0]);
    };
    await f.run('loadData()');
    await f.run('newExpense()');
    f.input('[name="amount"]', '70');
    f.input('[name="title"]', 'No duplicate');
    await f.click('#expense-form .button.primary[type="submit"]');
    await f.wait(() => f.$('#expense-form').dataset.submitting === 'false');
    const prefix = 'bill-splitter.pending-expense:';
    const sessionKey = Object.keys(f.w.sessionStorage).find((key) => key.startsWith(prefix));
    assert.equal(Boolean(sessionKey), storageAllowed);
    if (sessionKey)
      assert.equal(JSON.parse(f.w.sessionStorage.getItem(sessionKey)).attempt.key, calls[0].key);
    f.run('closeDialog()');
    await f.run('newExpense()');
    assert.equal(f.$('[name="verifyExpense"]').hidden, false);
    await f.click('[name="verifyExpense"]');
    await f.wait(() => !f.$('#action-dialog').open);
    assert.equal(calls.length, 2);
    assert.equal((await f.store.loadLedger(id)).expenses.length, 1);
    assert.equal(
      Object.keys(f.w.sessionStorage).some((key) => key.startsWith(prefix)),
      false,
    );
    await f.run('newExpense()');
    assert.equal(f.$('[name="verifyExpense"]').hidden, true);
  });

for (const language of ['zh-CN', 'en']) {
  test(`empty expenses explain the current ledger on both overview and expenses: ${language}`, async () => {
    const f = await fixture(language);
    const shared = language === 'en' ? /each person owes/ : /分摊结果/;
    for (const [projectType, expected] of [
      ['family', language === 'en' ? /household expenses/ : /家庭支出/],
      ['personal', language === 'en' ? /My spending/ : /我的消费/],
      ['general', shared],
    ]) {
      const id = await f.store.createLedger({ title: projectType, projectType, currency: 'CNY' });
      for (const view of ['overview', 'expenses']) {
        await f.run(`state.view='${view}';loadData(${JSON.stringify(id)})`);
        const hint = f.$('#main-content .empty-state p').textContent;
        assert.match(hint, expected);
        if (projectType !== 'general') assert.doesNotMatch(hint, shared);
      }
    }
  });

  test(`payment code notes do not suggest a different provider or an account number: ${language}`, async () => {
    const f = await fixture(language);
    f.context.apiRequest = async () => ({ codes: [] });
    for (const kind of ['wechat', 'alipay', 'other']) {
      await f.run('paymentCodes.manage()');
      await f.click(`[data-payment-code-edit="${kind}"]`);
      const note = f.$('#payment-code-form [name="note"]');
      assert.equal(note.placeholder, language === 'en' ? 'Trip expenses' : '旅行收款');
      assert.equal(note.required, false);
      assert.doesNotMatch(f.$('#payment-code-form').textContent, /支付宝|Alipay/);
      f.run('closeDialog()');
    }
  });
}

for (const language of ['zh-CN', 'en'])
  test(`first personal entry creates then records directly, restores drafts after language switch: ${language}`, async () => {
    const f = await fixture(language);
    await f.click('[data-action="personal-ledger"]');
    assert.equal(
      f.$('#dialog-title').textContent,
      language === 'en' ? 'Create personal ledger' : '创建个人账本',
    );
    assert.equal(f.$('[name="projectType"]').value, 'personal');
    assert.equal(f.$('[name="startDate"]'), null);
    assert.equal(f.$('[name="endDate"]'), null);
    assert.ok(f.$('[name="title"]').value);
    await f.click('#ledger-form [type="submit"]');
    await f.wait(() => f.$('#expense-form'));
    assert.equal((await f.store.listLedgers()).length, 1);
    assert.equal(
      f.$('#dialog-title').textContent,
      language === 'en' ? 'Add daily expense' : '记一笔日常开销',
    );
    assert.equal(f.$('.entry-sharing').open, false);
    assert.equal(f.$('.participant-shortcuts').closest('.entry-sharing'), f.$('.entry-sharing'));
    assert.equal(f.$('.entry-preview').hidden, true);
    assert.equal(f.$('[name="payer"]').value, 'owner');
    assert.equal(f.$('[name="participant"]').checked, true);
    f.input('[name="amount"]', '12.50');
    f.input('[name="title"]', '早餐 Breakfast');
    f.input('[name="date"]', '2026-11-10');
    f.input('[name="category"]', 'food');
    await f.run('activeEditor.flush()');
    f.run('closeDialog()');
    setLanguage(language === 'en' ? 'zh-CN' : 'en');
    await f.run('personalLedger()');
    assert.equal(f.$('[name="amount"]').value, '12.50');
    assert.equal(f.$('[name="title"]').value, '早餐 Breakfast');
    assert.equal(f.$('[name="date"]').value, '2026-11-10');
    assert.equal(f.$('[name="category"]').value, 'food');
    assert.equal(
      f.$('#dialog-title').textContent,
      language === 'en' ? '记一笔日常开销' : 'Add daily expense',
    );
    assert.equal(f.$('.entry-sharing').open, false);
    await f.click('#expense-form .primary[type="submit"]');
    await f.wait(() => !f.$('#action-dialog').open);
    const ledgers = await f.store.listLedgers(),
      snapshot = await f.store.loadLedger(ledgers[0].id);
    assert.equal(ledgers.length, 1);
    assert.equal(snapshot.expenses.length, 1);
    assert.deepEqual(snapshot.expenses[0].shares, { owner: 1250 });
    assert.equal(snapshot.expenses[0].payerMemberId, 'owner');
    await f.run('personalLedger()');
    assert.ok(f.$('#expense-form'));
    assert.equal(f.$('[name="amount"]').value, '');
    assert.equal((await f.store.listLedgers()).length, 1);
  });

for (const language of ['zh-CN', 'en'])
  test(`personal entry can add a participant and save shared expense without resetting fields: ${language}`, async () => {
    const f = await fixture(language);
    await f.click('[data-action="personal-ledger"]');
    await f.click('#ledger-form [type="submit"]');
    await f.wait(() => f.$('#expense-form'));
    f.input('[name="amount"]', '100');
    f.input('[name="title"]', '午餐 Lunch');
    f.input('[name="date"]', '2026-11-10');
    assert.equal(f.$('[data-joint-toggle]').hidden, true);
    f.$('.entry-sharing').open = true;
    await tick();
    assert.equal(f.$('.entry-preview').hidden, false);
    await f.click('#entry-member-toggle');
    assert.equal(f.w.document.activeElement, f.$('[name="inlineMemberName"]'));
    f.input('[name="inlineMemberName"]', 'Alice');
    await f.click('#entry-add-member');
    await f.wait(() => !f.$('#entry-members-done').disabled);
    assert.equal(f.$('.entry-sharing').open, true);
    assert.equal(f.$('.entry-preview').hidden, false);
    assert.equal(f.$('[name="amount"]').value, '100');
    assert.equal(f.$('[name="date"]').value, '2026-11-10');
    assert.equal(
      f.$('#dialog-title').textContent,
      language === 'en' ? 'Add a shared expense' : '记一笔共同开销',
    );
    assert.equal(f.w.document.querySelectorAll('[name="participant"]:checked').length, 2);
    await f.click('#entry-members-done');
    assert.equal(f.w.document.activeElement, f.$('#entry-member-toggle'));
    assert.equal(f.$('#entry-member-add').hidden, true);
    assert.equal(f.$('[data-joint-toggle]').hidden, false);
    await f.click('[data-joint-toggle]');
    assert.equal(f.$('#joint-payers').hidden, false);
    assert.equal(f.w.document.querySelectorAll('[data-joint-amount]').length, 2);
    assert.match(f.$('#joint-payers').textContent, /Alice/);
    await f.click('[data-joint-toggle]');
    await f.click('[data-split="percent"]');
    f.input('[data-percent="owner"]', '60');
    const other = [...f.w.document.querySelectorAll('[data-percent]')].find(
      (e) => e.dataset.percent !== 'owner',
    );
    assert.equal(Number(other.value), 40);
    await f.click('#expense-form .primary[type="submit"]');
    await f.wait(() => !f.$('#action-dialog').open);
    const id = (await f.store.listLedgers())[0].id,
      snapshot = await f.store.loadLedger(id),
      expense = snapshot.expenses[0];
    assert.equal(expense.shares.owner, 6000);
    assert.equal(expense.shares[other.dataset.percent], 4000);
    await f.run('personalLedger()');
    assert.equal(f.$('.entry-sharing'), null);
    assert.equal(f.$('.entry-preview').hidden, false);
  });

test('cancel and failed personal creation keep account unchanged and input retryable', async () => {
  const f = await fixture();
  await f.run('personalLedger()');
  await f.click('#ledger-form [data-action="close-dialog"]');
  assert.equal((await f.store.listLedgers()).length, 0);
  await f.run('personalLedger()');
  f.input('#ledger-form [name="title"]', '我的通勤');
  const create = f.store.createLedger;
  f.store.createLedger = async () => {
    throw Error('网络连接失败，请检查网络后重试。');
  };
  await f.click('#ledger-form [type="submit"]');
  assert.equal(f.$('[name="title"]').value, '我的通勤');
  assert.equal(f.$('#form-error').hidden, false);
  assert.equal(f.$('#ledger-form [type="submit"]').disabled, false);
  assert.equal((await f.store.listLedgers()).length, 0);
  f.store.createLedger = create;
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  assert.equal((await f.store.listLedgers()).length, 1);
});

test('shared-ledger creation retains project fields and member setup', async () => {
  const f = await fixture('en');
  f.run('newLedger()');
  assert.equal(f.$('#dialog-title').textContent, 'Create a shared ledger');
  assert.ok(f.$('[name="startDate"]'));
  assert.ok(f.$('[name="endDate"]'));
  f.input('#ledger-form [name="title"]', 'Trip');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  assert.equal(f.$('#expense-form'), null);
  assert.equal(f.run('state.view'), 'members');
  await f.run('newExpense()');
  assert.equal(f.$('.entry-sharing'), null);
  assert.equal(f.$('.entry-preview').hidden, false);
});

test('optional project fields follow the ledger type and retain dates and currency when collapsed', async () => {
  const f = await fixture('en');
  f.run('newLedger()');
  const options = f.$('.project-options');
  const type = f.$('[name="projectType"]');
  const choose = (value) => {
    type.value = value;
    type.dispatchEvent(new f.w.Event('change', { bubbles: true }));
  };
  assert.equal(options.open, false);
  assert.equal(
    options.querySelector('summary').textContent,
    'Dates and foreign currency (optional)',
  );
  for (const id of ['family', 'personal', 'general']) {
    choose('trip');
    assert.equal(options.open, true);
    choose(id);
    assert.equal(options.open, false);
  }
  f.input('#ledger-form [name="title"]', 'Road trip');
  choose('trip');
  f.input('[name="startDate"]', '2026-11-11');
  f.input('[name="endDate"]', '2026-11-13');
  f.input('[name="tripCurrency"]', 'JPY');
  choose('general');
  assert.equal(options.open, true);
  await f.click('.project-options summary');
  assert.equal(options.open, false);
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  f.run('projectSettings()');
  assert.equal(f.$('.project-options').open, true);
  assert.equal(f.$('[name="projectType"]').value, 'general');
  assert.equal(f.$('[name="startDate"]').value, '2026-11-11');
  assert.equal(f.$('[name="endDate"]').value, '2026-11-13');
  assert.equal(f.$('[name="tripCurrency"]').value, 'JPY');
});

test('editing an existing default currency preserves it even when it matches the ledger currency', async () => {
  const f = await fixture();
  const id = await f.store.createLedger({ title: '活动', currency: 'USD', tripCurrency: 'USD' });
  await f.run('loadData()');
  f.run('projectSettings()');
  assert.equal(f.$('.project-options').open, true);
  assert.equal(f.$('[name="tripCurrency"]').value, 'USD');
  await f.click('#project-form [type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  assert.equal((await f.store.loadLedger(id)).ledger.tripCurrency, 'USD');
});

test('single-person custom percentage draft stays expanded and preserves explicit allocation', async () => {
  const f = await fixture();
  await f.click('[data-action="personal-ledger"]');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  f.input('[name="amount"]', '100');
  f.input('[name="title"]', 'Breakfast');
  f.$('.entry-sharing').open = true;
  await tick();
  await f.click('[data-split="percent"]');
  f.input('[data-percent="owner"]', '60');
  await f.run('activeEditor.flush()');
  f.run('closeDialog()');
  setLanguage('en');
  await f.run('personalLedger()');
  assert.equal(f.$('.entry-sharing').open, true);
  assert.equal(f.$('.entry-preview').hidden, false);
  assert.equal(f.$('[data-percent="owner"]').value, '60');
  assert.equal(f.$('[name="amount"]').value, '100');
  await f.click('#expense-form .primary[type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  const id = (await f.store.listLedgers())[0].id,
    e = (await f.store.loadLedger(id)).expenses[0];
  assert.equal(e.shares.owner, 6000);
  assert.equal(e.amountCents, 10000);
});

test('save and continue stays compact for daily entries and creates separate bills', async () => {
  const f = await fixture();
  await f.click('[data-action="personal-ledger"]');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  f.input('[name="amount"]', '10');
  f.input('[name="title"]', 'Breakfast');
  f.input('[name="date"]', '2026-11-10');
  await f.click('[name="continueEntry"]');
  await f.wait(() => f.$('#expense-form [name="amount"]')?.value === '');
  assert.equal(f.$('.entry-sharing').open, false);
  assert.equal(f.$('[name="date"]').value, '2026-11-10');
  f.input('[name="amount"]', '3');
  f.input('[name="title"]', 'Metro');
  await f.click('#expense-form .primary[type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  const id = (await f.store.listLedgers())[0].id;
  assert.equal((await f.store.loadLedger(id)).expenses.length, 2);
});

test('successful creation with failed refresh does not open an editor on a previous ledger', async () => {
  const f = await fixture(),
    id = await f.store.createLedger({ title: 'Trip', currency: 'CNY' });
  await f.run('loadData()');
  await f.run('personalLedger()');
  const load = f.store.loadLedger;
  f.store.loadLedger = async (ledgerId) => {
    if (ledgerId !== id) throw Error('Failed to fetch');
    return load(ledgerId);
  };
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => !f.$('#action-dialog').open);
  assert.equal(f.$('#expense-form'), null);
  assert.equal((await f.store.listLedgers()).length, 2);
  assert.match(f.$('#toast').textContent, /已保存，但刷新失败/);
  f.store.loadLedger = load;
  await f.run('loadData()');
  await f.run('personalLedger()');
  assert.ok(f.$('#expense-form'));
  assert.equal(f.run('state.snapshot.ledger.projectType'), 'personal');
  assert.equal((await f.store.listLedgers()).length, 2);
});

test('unfinished participant tools remain visible when a self-only draft is restored', async () => {
  const f = await fixture();
  await f.click('[data-action="personal-ledger"]');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  f.$('.entry-sharing').open = true;
  await f.click('#entry-member-toggle');
  f.$('#batch-member-tools').open = true;
  f.input('#batch-member-names', 'Alice, Bob');
  f.input('[name="amount"]', '60');
  f.input('[name="title"]', 'Lunch');
  await f.run('activeEditor.flush()');
  f.run('closeDialog()');
  await f.run('personalLedger()');
  assert.equal(f.$('.entry-sharing').open, true);
  assert.equal(f.$('#entry-member-add').hidden, false);
  assert.equal(f.$('#batch-member-tools').open, true);
  assert.equal(f.$('#batch-member-names').value, 'Alice, Bob');
  await f.click('#entry-members-done');
  await f.click('#expense-form .primary[type="submit"]');
  assert.equal(f.$('.entry-sharing').open, true);
  assert.equal(f.$('#entry-member-add').hidden, false);
  assert.equal(f.$('#participant-tools-error').hidden, false);
  assert.equal(f.w.document.activeElement, f.$('[data-member-tool="preview-batch"]'));
  const id = (await f.store.listLedgers())[0].id;
  assert.equal((await f.store.loadLedger(id)).expenses.length, 0);
});

for (const stage of ['creation', 'load-button', 'load-hash'])
  test(`leaving first entry during delayed ${stage} does not reopen an editor`, async () => {
    const f = await fixture(),
      gate = deferred(),
      entered = deferred();
    let writes = 0;
    const create = f.store.createLedger,
      load = f.store.loadLedger;
    f.store.createLedger = async (data) => {
      writes++;
      const id = await create(data);
      if (stage === 'creation') {
        entered.resolve();
        await gate.promise;
      }
      return id;
    };
    f.store.loadLedger = async (id) => {
      const snapshot = await load(id);
      if (stage !== 'creation') {
        entered.resolve();
        await gate.promise;
      }
      return snapshot;
    };
    await f.click('[data-action="personal-ledger"]');
    await f.click('#ledger-form [type="submit"]');
    await entered.promise;
    if (stage === 'creation') await f.click('#ledger-form [data-action="close-dialog"]');
    if (stage === 'load-hash') {
      const changed = new Promise((resolve) =>
        f.w.addEventListener('hashchange', resolve, { once: true }),
      );
      f.w.location.hash = 'expenses';
      await changed;
    } else await f.click('#primary-nav [data-view="expenses"]');
    gate.resolve();
    await f.wait(() => f.run('saving') === 0);
    await tick();
    assert.equal(f.$('#action-dialog').open, false, 'leaving must not reopen the first expense');
    assert.equal(f.run('state.view'), 'expenses', 'late creation must not navigate back');
    assert.equal(writes, 1);
    const ledgers = await f.store.listLedgers();
    assert.equal(ledgers.length, 1);
    assert.equal((await load(ledgers[0].id)).expenses.length, 0);
    f.store.loadLedger = load;
    await f.run('personalLedger()');
    assert.equal(f.$('#action-dialog').open, true);
    assert.ok(f.$('#expense-form'));
    assert.equal(writes, 1);
  });

for (const action of ['cancel', 'escape', 'pagehide'])
  test(`delayed creation respects ${action} without losing the created ledger`, async () => {
    const f = await fixture(),
      gate = deferred(),
      create = f.store.createLedger;
    f.store.createLedger = async (data) => {
      const id = await create(data);
      await gate.promise;
      return id;
    };
    await f.run('personalLedger()');
    await f.click('#ledger-form [type="submit"]');
    if (action === 'cancel') await f.click('.dialog-close');
    if (action === 'escape') {
      f.$('#action-dialog').dispatchEvent(new f.w.Event('cancel'));
      f.$('#action-dialog').close();
    }
    if (action === 'pagehide') f.w.dispatchEvent(new f.w.Event('pagehide'));
    gate.resolve();
    await f.wait(() => f.run('saving') === 0);
    assert.equal(f.$('#expense-form'), null);
    assert.equal(f.run('state.view'), 'personal');
    assert.equal((await f.store.listLedgers()).length, 1);
    if (action !== 'pagehide') assert.equal(f.$('#action-dialog').open, false);
    await f.run('personalLedger()');
    assert.ok(f.$('#expense-form'));
    assert.equal((await f.store.listLedgers()).length, 1);
  });

for (const close of [false, true])
  test(`delayed ledger load preserves a replacement dialog, closed=${close}`, async () => {
    const f = await fixture(),
      gate = deferred(),
      entered = deferred(),
      load = f.store.loadLedger;
    f.store.loadLedger = async (id) => {
      const result = await load(id);
      entered.resolve();
      await gate.promise;
      return result;
    };
    await f.run('personalLedger()');
    await f.click('#ledger-form [type="submit"]');
    await entered.promise;
    f.run('newLedger()');
    f.input('#ledger-form [name="title"]', 'Next trip');
    if (close) await f.click('.dialog-close');
    gate.resolve();
    await f.wait(() => f.run('saving') === 0);
    assert.equal(f.$('#action-dialog').open, !close);
    assert.equal(f.$('#expense-form'), null);
    assert.equal(f.$('#ledger-form [name="title"]').value, 'Next trip');
    assert.equal(f.run('state.snapshot'), null);
  });

test('delayed creation load cannot replace a ledger selected afterwards', async () => {
  const f = await fixture(),
    old = await f.store.createLedger({ title: 'Trip', currency: 'CNY' }),
    gate = deferred(),
    entered = deferred(),
    load = f.store.loadLedger;
  await f.run('loadData()');
  f.store.loadLedger = async (id) => {
    const result = await load(id);
    if (id !== old) {
      entered.resolve();
      await gate.promise;
    }
    return result;
  };
  await f.run('personalLedger()');
  await f.click('#ledger-form [type="submit"]');
  await entered.promise;
  await f.run(`selectLedger(${JSON.stringify(old)})`);
  gate.resolve();
  await f.wait(() => f.run('saving') === 0);
  assert.equal(f.run('state.snapshot.ledger.id'), old);
  assert.equal(f.$('#action-dialog').open, false);
  assert.equal(new URL(f.w.location.href).searchParams.get('ledger'), old);
});

test('leaving while the first expense draft loads prevents a late editor', async () => {
  const f = await fixture(),
    gate = deferred(),
    entered = deferred(),
    get = f.drafts.get;
  f.drafts.get = async (key) => {
    const result = await get(key);
    entered.resolve();
    await gate.promise;
    return result;
  };
  await f.run('personalLedger()');
  await f.click('#ledger-form [type="submit"]');
  await entered.promise;
  await f.click('#primary-nav [data-view="expenses"]');
  gate.resolve();
  await f.wait(() => f.run('saving') === 0);
  assert.equal(f.$('#action-dialog').open, false);
  assert.equal(f.run('state.view'), 'expenses');
});

test('normal creation continues even when its programmatic close event arrives after the editor opens', async () => {
  const f = await fixture();
  let sendClose;
  f.$('#action-dialog').close = function () {
    this.open = false;
    sendClose = () => this.dispatchEvent(new f.w.Event('close'));
  };
  await f.run('personalLedger()');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  sendClose();
  assert.ok(f.run('activeEditor'));
  assert.equal(f.$('#action-dialog').open, true);
  f.input('[name="amount"]', '8');
  f.input('[name="title"]', 'Coffee');
  await f.click('#expense-form .primary[type="submit"]');
  await f.wait(() => f.run('saving') === 0);
  const ledgers = await f.store.listLedgers();
  assert.equal(ledgers.length, 1);
  assert.equal((await f.store.loadLedger(ledgers[0].id)).expenses.length, 1);
});

test('returning to an existing personal ledger also cancels a delayed load on navigation', async () => {
  const f = await fixture();
  await f.run('personalLedger()');
  await f.click('#ledger-form [type="submit"]');
  await f.wait(() => f.$('#expense-form'));
  f.run('closeDialog()');
  const gate = deferred(),
    entered = deferred(),
    load = f.store.loadLedger;
  f.store.loadLedger = async (id) => {
    const result = await load(id);
    entered.resolve();
    await gate.promise;
    return result;
  };
  const pending = f.run('personalLedger()');
  await entered.promise;
  await f.click('#primary-nav [data-view="expenses"]');
  gate.resolve();
  await pending;
  assert.equal(f.$('#action-dialog').open, false);
  assert.equal(f.run('state.view'), 'expenses');
  assert.equal((await f.store.listLedgers()).length, 1);
});

for (const type of ['personal', 'general'])
  for (const way of ['hash', 'cached-return', 'popstate'])
    for (const submitted of [false, true])
      test(`obsolete ${type} creation cannot submit again after ${way}, submitted=${submitted}`, async () => {
        const f = await fixture(),
          old = await f.store.createLedger({ title: 'Existing shared', currency: 'CNY' });
        await f.run('loadData()');
        const gate = deferred(),
          create = f.store.createLedger;
        let writes = 0;
        f.store.createLedger = async (data) => {
          writes++;
          const id = await create(data);
          await gate.promise;
          return id;
        };
        if (type === 'personal') await f.run('personalLedger()');
        else f.run('newLedger()');
        f.input('#ledger-form [name="title"]', 'New ledger');
        const form = f.$('#ledger-form');
        if (submitted) await f.click('#ledger-form [type="submit"]');
        await leaveCreation(f, way);
        gate.resolve();
        await f.wait(() => f.run('saving') === 0);
        // Even a queued submit event on the abandoned form must not send a write.
        for (let i = 0; i < 2; i++) {
          form.dispatchEvent(new f.w.Event('submit', { bubbles: true, cancelable: true }));
          await tick();
          await f.wait(() => f.run('saving') === 0);
        }
        assert.equal(writes, submitted ? 1 : 0, 'obsolete form must not create additional ledgers');
        assert.equal(
          f.$('#action-dialog').open,
          false,
          'navigation must end the old creation form',
        );
        assert.equal(f.run('state.snapshot.ledger.id'), old);
        if (type === 'personal') {
          await f.run('personalLedger()');
          if (!submitted) {
            await f.click('#ledger-form [type="submit"]');
            await f.wait(() => f.$('#expense-form'));
          }
          assert.ok(f.$('#expense-form'));
          assert.equal(writes, 1);
        } else if (submitted) {
          const created = (await f.store.listLedgers()).find((row) => row.id !== old);
          await f.run(`selectLedger(${JSON.stringify(created.id)})`);
          await f.run('newExpense()');
          assert.ok(f.$('#expense-form'));
        } else {
          f.run('newLedger()');
          f.input('#ledger-form [name="title"]', 'Fresh shared');
          await f.click('#ledger-form [type="submit"]');
          await f.wait(() => f.run('saving') === 0);
          assert.equal(f.run('state.view'), 'members');
          assert.equal(writes, 1);
          assert.equal(f.$('#action-dialog').open, false);
        }
        assert.equal((await f.store.listLedgers()).length, 2);
      });

for (const type of ['personal', 'general'])
  test(`automatic sync cannot leave a resubmittable obsolete ${type} creation`, async () => {
    const f = await fixture(),
      old = await f.store.createLedger({ title: 'Existing shared', currency: 'CNY' });
    await f.run('loadData()');
    const gate = deferred(),
      create = f.store.createLedger,
      scheduled = new Map();
    let writes = 0,
      checks = 0,
      timerId = 0;
    f.store.createLedger = async (data) => {
      writes++;
      const id = await create(data);
      await gate.promise;
      return id;
    };
    f.store.listUpdates = async () => {
      checks++;
      return (await f.store.listLedgers()).map((row) => ({ id: row.id }));
    };
    f.context.syncTimers = {
      setTimer: (fn) => {
        scheduled.set(++timerId, fn);
        return timerId;
      },
      clearTimer: (id) => scheduled.delete(id),
    };
    f.run(
      "state.store.mode='api';autoSync=createAutoSync({check:syncChanges,onUnauthorized:clearSession,visible:()=>true,...syncTimers});autoSync.start()",
    );
    try {
      if (type === 'personal') await f.run('personalLedger()');
      else f.run('newLedger()');
      f.input('#ledger-form [name="title"]', 'New ledger');
      const form = f.$('#ledger-form');
      await f.click('#ledger-form [type="submit"]');
      await leaveCreation(f, 'hash');
      gate.resolve();
      await f.wait(() => f.run('saving') === 0);
      for (let i = 0; i < 4; i++) {
        const [id, run] = scheduled.entries().next().value;
        scheduled.delete(id);
        await run();
      }
      assert.equal(checks, 4);
      assert.equal(f.run('state.ledgers.length'), 2);
      assert.equal(f.run('state.snapshot.ledger.id'), old);
      form.dispatchEvent(new f.w.Event('submit', { bubbles: true, cancelable: true }));
      await tick();
      await f.wait(() => f.run('saving') === 0);
      assert.equal(writes, 1);
      assert.equal((await f.store.listLedgers()).length, 2);
      assert.equal(f.$('#action-dialog').open, false);
    } finally {
      f.run('autoSync.stop()');
    }
  });

test('clicking the current navigation tab ends an unsubmitted creation without relying on hashchange', async () => {
  const f = await fixture();
  await f.run('personalLedger()');
  const form = f.$('#ledger-form');
  await f.click('#primary-nav [data-view="personal"]');
  assert.equal(f.$('#action-dialog').open, false);
  form.dispatchEvent(new f.w.Event('submit', { bubbles: true, cancelable: true }));
  await tick();
  await f.wait(() => f.run('saving') === 0);
  assert.equal((await f.store.listLedgers()).length, 0);
  await f.run('personalLedger()');
  assert.ok(f.$('#ledger-form'));
  assert.equal(f.$('#action-dialog').open, true);
});

for (const language of ['zh-CN', 'en'])
  test(`expense row distinguishes no personal debt from globally settled: ${language}`, async () => {
    const f = await fixture(language),
      id = await f.store.createLedger({ title: 'Shared', currency: 'CNY' }),
      b = await f.store.addMember(id, 'B'),
      c = await f.store.addMember(id, 'C');
    const absent = await f.store.addExpense(id, {
      title: 'Taxi',
      date: '2026-11-16',
      amountCents: 2000,
      payerMemberId: b,
      shares: { [b]: 1000, [c]: 1000 },
    });
    const own = await f.store.addExpense(id, {
      title: 'Dinner',
      date: '2026-11-16',
      amountCents: 3000,
      payerMemberId: b,
      shares: { owner: 1000, [b]: 1000, [c]: 1000 },
    });
    const refresh = () => f.run(`state.view='expenses';loadData(${JSON.stringify(id)})`);
    const relation = (bill) => f.$(`[data-expense="${bill}"] .expense-amount small`).textContent;
    await refresh();
    assert.equal(relation(absent), language === 'en' ? 'Nothing for me to settle' : '我无待收付');
    assert.ok(
      f.$(`[data-expense="${absent}"] .badge`).textContent !==
        (language === 'en' ? 'Settled' : '已结清'),
    );
    assert.match(relation(own), /10\.00/);
    await f.store.recordPayment(id, {
      expenseId: own,
      fromMemberId: 'owner',
      toMemberId: b,
      expectedVersion: 1,
      expectedRemaining: 1000,
      amountCents: 1000,
      date: '2026-11-16',
    });
    await refresh();
    assert.equal(relation(own), language === 'en' ? 'Nothing for me to settle' : '我无待收付');
    let e = (await f.store.loadLedger(id)).expenses.find((e) => e.id === own);
    await f.store.recordPayment(id, {
      expenseId: own,
      fromMemberId: c,
      toMemberId: b,
      expectedVersion: e.version,
      expectedRemaining: 1000,
      amountCents: 1000,
      date: '2026-11-16',
    });
    await refresh();
    assert.equal(relation(own), language === 'en' ? 'Settled' : '已结清');
    await f.store.reverseExpense(id, absent);
    await refresh();
    assert.equal(relation(absent), language === 'en' ? 'Reversed' : '已撤销');
  });
