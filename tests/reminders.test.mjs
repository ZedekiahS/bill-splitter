import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reminderItems, reminderMessage } from '../public/scripts/reminders.mjs';
import { quietHour } from '../server/reminders.mjs';

const now = new Date('2026-12-05T04:00:00Z');
const snapshot = (overrides = {}) => ({
  ledger: {
    id: 'L1',
    title: '合租',
    currency: 'CNY',
    timeZone: 'Asia/Shanghai',
    ownerUid: 'u-owner',
    status: 'active',
  },
  members: [
    { id: 'owner', uid: 'u-owner', name: '小林' },
    { id: 'm2', uid: 'u-friend', name: 'Zed' },
    { id: 'm3', uid: null, name: '新室友' },
  ],
  expenses: [
    {
      id: 'e1',
      status: 'active',
      date: '2026-11-30',
      amountCents: 6000,
      payerMemberId: 'owner',
      shares: { owner: 3000, m2: 3000 },
      repaid: {},
    },
  ],
  templates: [
    {
      id: 't1',
      title: '房租',
      status: 'active',
      frequency: 'monthly',
      startDate: '2026-12-01',
      createdByUid: 'u-owner',
    },
  ],
  occurrences: [],
  invites: [{ id: 'tok', memberId: 'm3', status: 'open', expiresAt: '2026-12-10T00:00:00Z' }],
  claims: [{ inviteToken: 'tok', uid: 'u-new', status: 'pending' }],
  ...overrides,
});

test('owners hear about claims and due bills; debtors about old debts', () => {
  const owner = reminderItems(snapshot(), 'u-owner', { now });
  assert.deepEqual(
    owner.map((i) => i.key),
    ['claim:L1:tok:u-new', 'due:L1:' + owner[1].key.split(':').slice(2).join(':')],
  );
  assert.equal(owner[0].name, '新室友');
  assert.equal(owner[1].date, '2026-12-01');

  assert.deepEqual(reminderItems(snapshot(), 'u-friend', { now }), [], 'five days is not overdue');
  const [debt] = reminderItems(snapshot(), 'u-friend', { now, overdueDays: 3 });
  assert.equal(debt.kind, 'owe');
  assert.equal(debt.amount, '¥30.00');
  assert.equal(debt.days, 5);
  assert.deepEqual(reminderItems(snapshot(), 'u-friend', { now, overdueDays: 0 }), []);
});

test('archived ledgers and expired invitations stay quiet', () => {
  const quiet = snapshot({
    invites: [{ id: 'tok', memberId: 'm3', status: 'open', expiresAt: '2026-12-01T00:00:00Z' }],
    templates: [],
  });
  assert.deepEqual(reminderItems(quiet, 'u-owner', { now }), []);
  const archived = snapshot();
  archived.ledger.status = 'archived';
  assert.deepEqual(reminderItems(archived, 'u-owner', { now }), []);
});

test('one message summarizes several items in the person’s language', () => {
  const items = reminderItems(snapshot(), 'u-owner', { now });
  const zh = reminderMessage(items);
  assert.equal(zh.title, '账单提醒');
  assert.equal(zh.body, '「合租」：新室友 申请认领成员，等你核对批准（还有 1 项）');
  assert.equal(zh.tag, 'bill-splitter-reminders');
  const en = reminderMessage(items.slice(1), 'en');
  assert.equal(en.body, '合租: recurring bill "房租" was due 2026-12-01 and needs confirming');
  assert.equal(en.tag, items[1].key);
});

test('quiet hours are 21:00–09:00 in the person’s time zone', () => {
  assert.equal(quietHour('Asia/Shanghai', now), false);
  assert.equal(quietHour('Asia/Shanghai', new Date('2026-12-05T13:30:00Z')), true);
  assert.equal(quietHour('America/New_York', now), true);
});

test('VAPID keys are decoded from URL-safe base64', async () => {
  const { applicationServerKey } = await import('../public/scripts/reminder-settings.mjs');
  const bytes = Uint8Array.from([251, 255, 0, 1, 2]);
  const key = Buffer.from(bytes).toString('base64url');
  assert.deepEqual(applicationServerKey(key), bytes);
});

test('payment notices from statement links read naturally', () => {
  const item = {
    kind: 'notice',
    key: 'notice:1',
    ledgerId: 'L1',
    ledgerTitle: '合租',
    name: '访客',
    amount: '¥30.00',
  };
  assert.equal(
    reminderMessage([item]).body,
    '「合租」：访客 说已经转给你 ¥30.00，请核对后记录收款',
  );
  assert.equal(
    reminderMessage([item], 'en').body,
    '合租: 访客 says they paid you ¥30.00. Check and record it',
  );
});
