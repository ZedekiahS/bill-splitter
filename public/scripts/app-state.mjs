// Shared state and small helpers for the ledger app (app.html). Every page
// module reads the same `state` object; nothing here imports another page.
import refundMessages from './refund-messages.mjs';
import analyticsMessages from './analytics-messages.mjs';
import { calendarDate } from './ledger-time.mjs';
import accountMessages from './account-messages.mjs';
import { memberTone } from './member-tone.mjs';
import { t, formatDate, translateError, registerMessages } from './i18n.mjs';
import messages from './app-messages.mjs';
import { formatMoney, expenseDebts } from './ledger-core.mjs';
import featureMessages from './feature-messages.mjs';
import { createDraftStore } from './expense-drafts.mjs';

registerMessages(messages);
registerMessages(refundMessages);
registerMessages(analyticsMessages);
registerMessages(accountMessages);
registerMessages(featureMessages);

export const $ = (selector) => document.querySelector(selector);
export const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const params = new URLSearchParams(location.search);
export const demo = params.get('demo') === '1';
export const state = {
  store: null,
  ledgers: [],
  snapshot: null,
  view: location.hash.slice(1) || 'overview',
  filter: 'all',
  search: '',
  expenseFilters: { memberId: '', memberRole: 'any', from: '', to: '', status: 'all' },
  filterError: '',
  filtersExpanded: false,
  expenseTab: 'records',
  showArchived: false,
  starting: true,
  startupError: null,
  invitation: null,
  claimSubmitted: false,
};
export const draftStore = createDraftStore();
export const reportConfigs = { personal: {}, project: {} };
export const views = [
  { id: 'overview', name: '总览', icon: 'home' },
  { id: 'expenses', name: '账单', icon: 'receipt' },
  { id: 'settlements', name: '结算', icon: 'arrows' },
  { id: 'members', name: '成员', icon: 'people' },
  { id: 'personal', name: '我的消费', icon: 'chart' },
];
const paths = {
  receive: 'M18 6 6 18M6 7v11h11',
  send: 'M6 18 18 6M7 6h11v11',
  scan: 'M4 9V5h4m8 0h4v4m0 6v4h-4m-8 0H4v-4M3 12h18',
  chart: 'M4 3v18h17M8 16v-5m5 5V6m5 10v-8',
  home: 'M3 10 12 3l9 7M5 9v12h5v-7h4v7h5V9',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6M9 12h6',
  arrows: 'M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4',
  people:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M15 4a4 4 0 0 1 0 8m7 9v-2a4 4 0 0 0-3-4M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M5 12h14m-5-5 5 5-5 5',
  share: 'M12 16V3m-4 4 4-4 4 4M5 10v11h14V10',
  check: 'm5 12 4 4L19 6',
  close: 'm6 6 12 12M6 18 18 6',
  book: 'M4 4h7a3 3 0 0 1 3 3v14a3 3 0 0 0-3-3H4V4Zm10 3a3 3 0 0 1 3-3h3v14h-3a3 3 0 0 0-3 3',
  search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
};
export const icon = (name) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.receipt}"/></svg>`;
export const money = (cents) => formatMoney(cents, state.snapshot?.ledger.currency || 'CNY');
export const member = (id) => state.snapshot?.members.find((m) => m.id === id);
export const memberName = (id) => member(id)?.name || t('成员');
export const mine = () =>
  state.snapshot?.members.find((m) => m.uid === state.store.currentUser.uid);
export const owner = () => state.snapshot?.ledger.ownerUid === state.store.currentUser.uid;
export const archived = () => state.snapshot?.ledger.status === 'archived';
export const canReceive = (expense, toMemberId = expense.payerMemberId) =>
  !archived() && (owner() || member(toMemberId)?.uid === state.store.currentUser.uid);
export function receiptAction(toMemberId, ownLabel = '记录收款') {
  return t(toMemberId === mine()?.id ? ownLabel : '代确认收款');
}
export const activeExpenses = () => state.snapshot.expenses.filter((e) => e.status !== 'reversed');
export const outstanding = (expense) =>
  expenseDebts(expense).reduce((n, row) => n + row.amountCents, 0);
export const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const ledgerDate = () => calendarDate(state.snapshot?.ledger.timeZone);
export const amountText = (cents) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
export const avatar = (id) =>
  `<span class="avatar" data-tone="${memberTone(state.snapshot?.members, id)}" aria-hidden="true">${escape(Array.from(memberName(id))[0])}</span>`;
// Family ledgers never split, and a personal ledger with one member has nobody to
// settle with. Older debts or payments keep the settlement pages available.
export const usesSettlements = () => {
  const s = state.snapshot;
  if (!s) return true;
  const alone = s.ledger.projectType === 'personal' && s.members.length === 1;
  if (s.ledger.projectType !== 'family' && !alone) return true;
  return s.payments.length > 0 || activeExpenses().some((e) => outstanding(e) > 0);
};
export const dateText = (date) => formatDate(date);

export function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    node.hidden = true;
  }, 4200);
}
export function errorMessage(error) {
  return translateError(error);
}
export function empty(title, text, action = '') {
  return `<div class="empty-state">${icon('book')}<h3>${escape(title)}</h3><p>${escape(text)}</p>${action}</div>`;
}
export function heading(title, subtitle, actions = '') {
  return `<div class="page-heading"><div class="heading-copy"><h1>${title}</h1>${subtitle ? `<p>${subtitle}</p>` : ''}</div><div class="page-actions">${actions}</div></div>`;
}
export const newExpenseButton = () =>
  archived()
    ? ''
    : `<button class="button secondary" data-action="smart-entry">${icon('scan')}${t('智能记账')}</button><button class="button primary" data-action="new-expense">${icon('plus')}${t('记一笔')}</button>`;
const createdTime = (value) => (value?.toMillis ? value.toMillis() : Date.parse(value) || 0);
const newestFirst = (a, b) =>
  String(b.date).localeCompare(String(a.date)) ||
  createdTime(b.createdAt) - createdTime(a.createdAt);
export function sortedExpenses() {
  return [...state.snapshot.expenses].sort(newestFirst);
}
export function sortedPayments() {
  return [...state.snapshot.payments].sort(newestFirst);
}
