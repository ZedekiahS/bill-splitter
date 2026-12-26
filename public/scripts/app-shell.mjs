// App shell: loading and background sync, the page router (render), and the
// shared dialog and form helpers. Counters that guard against stale responses
// live here; other modules change them only through the setters below.
import { createDialogLifecycle } from './dialog-lifecycle.mjs';
import { clearPrivateCache } from './pwa.mjs';
import { t } from './i18n.mjs';
import { closeReceiptViewer } from './receipt-viewer.mjs';
import { createOverlayHistory } from './overlay-history.mjs';
import { bindExpenseSearch } from './expense-search.mjs';
import { createAutoSync } from './auto-sync.mjs';
import {
  $,
  escape,
  params,
  demo,
  state,
  reportConfigs,
  views,
  icon,
  owner,
  archived,
  usesSettlements,
  toast,
  errorMessage,
  empty,
  heading,
} from './app-state.mjs';
import { overview, renderPendingTasks } from './overview-page.mjs';
import { updateExpenseResults, expensesView, renderSavedDrafts } from './expenses-page.mjs';
import { settlementsView, renderPaidNotices } from './settlements-page.mjs';
import { membersView } from './members-page.mjs';
import { consumptionShell, renderConsumption } from './personal-page.mjs';
import { showInvitation, showSignedOutInvitation } from './invitation-page.mjs';
import { paymentCodes } from './account-page.mjs';

export let lastActivity = Date.now();
export let activeEditor = null;
export let dataGeneration = 0,
  loadingData = 0,
  saving = 0,
  syncSignature = null,
  autoSync = null,
  dialogRefresh = null;
export let reportGeneration = 0;
// Other page modules cannot assign these bindings directly.
export const noteActivity = () => (lastActivity = Date.now());
export const setActiveEditor = (editor) => (activeEditor = editor);
export const setDialogRefresh = (refresh) => (dialogRefresh = refresh);
export const bumpDataGeneration = () => ++dataGeneration;
export const bumpReportGeneration = () => ++reportGeneration;
export const trackSaving = (delta) => (saving += delta);
export const dialogs = createDialogLifecycle({
  dialog: $('#action-dialog'),
  release: () => {
    activeEditor?.flush();
    activeEditor = null;
    dialogRefresh = null;
  },
  wake: () => autoSync?.wake(),
  opened: () => overlayHistory.opened(),
});
export const overlayHistory = createOverlayHistory({
  overlays: [
    { isOpen: () => $('#action-dialog').open, close: () => closeDialog() },
    {
      isOpen: () => Boolean(document.querySelector('#receipt-viewer')?.open),
      close: () => closeReceiptViewer(),
    },
  ],
});
// Rewrites the address of the current history entry and keeps its dialog marker.
export function replaceUrl(url) {
  history.replaceState(history.state ?? null, '', url);
  overlayHistory.replaced(url.hash);
}
export function showStartupError() {
  $('#main-content').innerHTML = empty(
    t('暂时无法打开账本'),
    errorMessage(state.startupError),
    `<a class="button primary" href="app.html?demo=1">${t('试用账本')}</a><a class="button secondary" href="index.html">${t('返回登录')}</a>`,
  );
}
export function showSignIn() {
  $('#account-name').textContent = t('未登录');
  $('.avatar-self').textContent = '?';
  // Nothing in the top bar works before signing in, apart from the language.
  $('.scope-control').hidden = true;
  $('.sidebar-ledgers').hidden = true;
  $('.sidebar-foot').hidden = true;
  for (const button of document.querySelectorAll('.topbar-actions button')) button.hidden = true;
  if (params.has('invite') && !demo) {
    void showSignedOutInvitation(params.get('invite'));
    return;
  }
  $('#main-content').innerHTML = empty(
    t('登录后，继续你的账本'),
    t('收到邀请？请打开朋友发来的链接申请加入。'),
    `<a class="button primary" href="index.html?next=${encodeURIComponent(location.pathname + location.search)}">${t('登录账号')}</a><a class="button secondary" href="app.html?demo=1">${t('先试用')}</a>`,
  );
}
export async function loadData(preferredId, isCurrent = () => true) {
  const generation = ++dataGeneration;
  loadingData++;
  try {
    const oldId = state.snapshot?.ledger.id;
    const ledgers = await state.store.listLedgers();
    const id = [
      preferredId,
      oldId,
      params.get('ledger'),
      ledgers.find((row) => row.status !== 'archived')?.id,
      ledgers[0]?.id,
    ].find((id) => ledgers.some((l) => l.id === id));
    const snapshot = id ? await state.store.loadLedger(id) : null;
    if (generation !== dataGeneration || !isCurrent()) return false;
    state.ledgers = ledgers;
    state.snapshot = snapshot;
    if (id !== oldId) {
      state.search = '';
      state.filter = 'all';
      state.expenseFilters = { memberId: '', memberRole: 'any', from: '', to: '', status: 'all' };
      state.expenseTab = 'records';
      state.showArchived = false;
    }
    state.startupError = null;
    render();
    if (id) {
      const url = new URL(location.href);
      url.searchParams.set('ledger', id);
      url.hash = state.view;
      replaceUrl(url);
    }
    return true;
  } finally {
    loadingData = Math.max(0, loadingData - 1);
  }
}
function syncBlocked() {
  // Foreground loading/recovery owns the report until it finishes. Starting a
  // parallel background read would let an older snapshot overwrite that result.
  return (
    state.starting ||
    loadingData ||
    saving ||
    Boolean($('#budget-form')) ||
    Boolean($('input[data-budget-month][data-editing="true"]')) ||
    Boolean($('#consumption-report[aria-busy="true"]')) ||
    Boolean(
      document.activeElement?.matches?.(
        '#expense-search, #ledger-picker, .expense-filter-fields input, .expense-filter-fields select, input[data-report-filter][data-editing="true"]',
      ),
    )
  );
}
async function syncChanges() {
  if (!state.store || syncBlocked()) return;
  const generation = dataGeneration,
    reportVersion = reportGeneration,
    store = state.store,
    view = state.view;
  const valid = () =>
    generation === dataGeneration &&
    reportVersion === reportGeneration &&
    store === state.store &&
    view === state.view &&
    !syncBlocked();
  // Pending applicants have no ledger revision yet. Poll their invitation directly.
  if (params.has('invite') && !state.inviteAccepted) {
    try {
      const invite = await store.getInvite(params.get('invite'));
      if (!valid()) return;
      if (
        invite.alreadyMember ||
        invite.claimStatus !== state.invitation?.claimStatus ||
        invite.status !== state.invitation?.status
      )
        await showInvitation(params.get('invite'));
    } catch (error) {
      if ([400, 403, 404].includes(error.status) && valid() && state.invitation)
        await showInvitation(params.get('invite'));
      else throw error;
    }
    return;
  }
  const updates = await store.listUpdates(),
    signature = JSON.stringify(updates);
  if (!valid() || signature === syncSignature) return;
  const ledgers = await store.listLedgers(),
    oldId = state.snapshot?.ledger.id;
  const id = [
    oldId,
    params.get('ledger'),
    ledgers.find((row) => row.status !== 'archived')?.id,
    ledgers[0]?.id,
  ].find((id) => ledgers.some((row) => row.id === id));
  const snapshot = id ? await store.loadLedger(id) : null;
  if (!valid()) return;
  // Fetch before repainting: keep the current report and any in-progress date input intact.
  const consumptionData = state.view === 'personal' ? await store.personalConsumption() : undefined;
  if (!valid()) return;
  const changed =
    Boolean(state.startupError) ||
    JSON.stringify([state.ledgers, state.snapshot]) !== JSON.stringify([ledgers, snapshot]);
  state.ledgers = ledgers;
  state.snapshot = snapshot;
  syncSignature = signature;
  state.startupError = null;
  if (!changed && state.view !== 'personal') {
    // Only a payment report or withdrawal arrived; the page itself stays as it is.
    if (state.view === 'overview') renderPendingTasks();
    if (state.view === 'settlements') renderPaidNotices();
    return;
  }
  if (id !== oldId) {
    closeDialog();
    state.search = '';
    state.filter = 'all';
    state.expenseFilters = { memberId: '', memberRole: 'any', from: '', to: '', status: 'all' };
    state.expenseTab = 'records';
    state.showArchived = false;
  }
  const scrollY = window.scrollY;
  const reportFilter = document.activeElement?.dataset?.reportFilter;
  const expandedHistory = new Set(
    [...document.querySelectorAll('details[data-history-id][open]')].map(
      (row) => row.dataset.historyId,
    ),
  );
  render({ consumptionData });
  if (reportFilter)
    [...document.querySelectorAll('[data-report-filter]')]
      .find((el) => el.dataset.reportFilter === reportFilter)
      ?.focus({ preventScroll: true });
  if ($('#action-dialog').open) dialogRefresh?.();
  for (const row of document.querySelectorAll('details[data-history-id]'))
    row.open = expandedHistory.has(row.dataset.historyId);
  window.scrollTo({ top: scrollY, behavior: 'instant' });
  const url = new URL(location.href);
  if (id) url.searchParams.set('ledger', id);
  else url.searchParams.delete('ledger');
  replaceUrl(url);
}
// Clears the open ledger after leaving or deleting it; other ledgers stay listed.
export function forgetLedger(id) {
  state.ledgers = state.ledgers.filter((row) => row.id !== id);
  if (state.snapshot?.ledger.id !== id) return;
  closeReceiptViewer();
  state.snapshot = null;
  state.search = '';
  state.filter = 'all';
  state.expenseFilters = { memberId: '', memberRole: 'any', from: '', to: '', status: 'all' };
  state.expenseTab = 'records';
  const url = new URL(location.href);
  url.searchParams.delete('ledger');
  replaceUrl(url);
  render();
}
export function clearSession() {
  clearPrivateCache();
  dialogs.leave();
  closeReceiptViewer();
  ++dataGeneration;
  loadingData = 0;
  autoSync?.stop();
  closeDialog();
  reportConfigs.personal = {};
  reportConfigs.project = {};
  state.store = null;
  state.snapshot = null;
  state.ledgers = [];
  state.invitation = null;
  for (const selector of ['#primary-nav', '#mobile-nav', '#ledger-nav', '#ledger-picker'])
    $(selector).innerHTML = '';
  showSignIn();
}
export function startAutoSync() {
  autoSync ??= createAutoSync({
    check: syncChanges,
    onUnauthorized: clearSession,
    idle: () => Date.now() - lastActivity,
  });
  autoSync.start();
}
export function render({ consumptionData } = {}) {
  // Returning to the same page still makes responses from its previous visit stale.
  ++reportGeneration;
  if (state.view === 'settlements' && !usesSettlements()) {
    state.view = 'overview';
    const url = new URL(location.href);
    url.hash = state.view;
    replaceUrl(url);
  }
  const nav = views
    .filter((v) => v.id !== 'settlements' || usesSettlements())
    .map(
      (v) =>
        `<button class="nav-item ${state.view === v.id ? 'active' : ''}" data-view="${v.id}" ${state.view === v.id ? 'aria-current="page"' : ''}>${icon(v.icon)}<span>${t(v.name)}</span></button>`,
    )
    .join('');
  $('#primary-nav').innerHTML = nav;
  $('#mobile-nav').innerHTML = nav;
  const activeLedgers = state.ledgers.filter((l) => l.status !== 'archived'),
    archivedLedgers = state.ledgers.filter((l) => l.status === 'archived');
  $('#ledger-picker').innerHTML =
    [...activeLedgers, ...archivedLedgers]
      .map(
        (l) =>
          `<option value="${escape(l.id)}" ${l.id === state.snapshot?.ledger.id ? 'selected' : ''}>${escape(l.title)}${l.status === 'archived' ? ' · ' + t('已归档') : ''}</option>`,
      )
      .join('') +
    `<option value="__new__">${t('＋ 新建账本')}</option>${!demo ? `<option value="__import__">${t('导入账本')}</option>` : ''}`;
  $('#ledger-nav').innerHTML = activeLedgers
    .map(
      (l) =>
        `<button class="ledger-nav-item ${state.view !== 'personal' && l.id === state.snapshot?.ledger.id ? 'active' : ''}" data-ledger="${escape(l.id)}"><span class="ledger-dot"></span><span>${escape(l.title)}</span></button>`,
    )
    .join('');
  if (archivedLedgers.length)
    $('#ledger-nav').insertAdjacentHTML(
      'beforeend',
      `<button class="text-link archived-ledgers-link" data-action="archived-ledgers">${t('已归档账本')} (${archivedLedgers.length})</button>`,
    );
  $('.sidebar-ledgers').hidden = false;
  const hideLedger = state.view === 'personal' || !state.snapshot;
  $('.scope-control').hidden = hideLedger;
  $('[data-action="ledger-options"]').hidden = hideLedger;
  if (state.view === 'personal' && !state.snapshot) {
    $('#main-content').innerHTML = consumptionShell(true);
    renderConsumption(consumptionData);
    return;
  }
  if (!state.snapshot) {
    $('#main-content').innerHTML =
      heading(t('从第一本账开始')) +
      empty(
        t('还没有共享账本'),
        t('新建账本后，可以先用名字添加成员。'),
        `<button class="button primary" data-action="new-ledger">${t('新建账本')}</button>${!demo ? `<button class="button secondary" data-action="import-ledger">${t('导入账本')}</button>` : ''}`,
      );
    return;
  }
  if (state.view !== 'project-stats' && !views.some((v) => v.id === state.view))
    state.view = 'overview';
  $('#main-content').innerHTML = {
    overview: overview,
    expenses: expensesView,
    settlements: settlementsView,
    members: membersView,
    personal: () => consumptionShell(true),
    'project-stats': () => consumptionShell(false),
  }[state.view]();
  $('#main-content').insertAdjacentHTML(
    'afterbegin',
    state.view !== 'personal' && archived()
      ? `<p class="ledger-archive-status">${t('已归档 · 只读')} ${owner() ? `<button class="text-link" data-action="restore-ledger">${t('恢复账本')}</button>` : ''}</p>`
      : '',
  );
  if (state.view === 'overview') renderPendingTasks();
  if (state.view === 'settlements') renderPaidNotices();
  if (state.view === 'settlements' && !demo)
    paymentCodes.hydrate($('#main-content'), state.snapshot.ledger.id);
  if (['personal', 'project-stats'].includes(state.view)) renderConsumption(consumptionData);
  document.querySelector('.scope-control').hidden = state.view === 'personal';
  document.querySelector('[data-action="ledger-options"]').hidden = state.view === 'personal';
  if (state.view === 'expenses' && state.expenseTab === 'saved-drafts') renderSavedDrafts();
  if (archived())
    $('#main-content')
      .querySelectorAll(
        '[data-action="new-template"],[data-use-template],[data-template-from-expense],[data-approve]',
      )
      .forEach((button) => (button.hidden = true));
  if (state.view === 'expenses' && state.expenseTab === 'records')
    bindExpenseSearch($('#expense-search'), (value) => {
      state.search = value;
      updateExpenseResults();
    });
  document.querySelectorAll('[data-expense-filter]').forEach((input) =>
    input.addEventListener('change', () => {
      state.expenseFilters[input.dataset.expenseFilter] = input.value;
      if (input.dataset.expenseFilter === 'status') {
        const shortcut = document.querySelector('[data-filter="open"]');
        shortcut?.classList.toggle('active', input.value === 'open');
        shortcut?.setAttribute('aria-pressed', String(input.value === 'open'));
      }
      updateExpenseResults();
    }),
  );
}

export function openDialog(title, body, footer = '', wide = false, options = {}) {
  return dialogs.open((d) => {
    d.classList.remove('history-dialog', 'personal-entry-dialog');
    d.classList.toggle('wide-dialog', wide);
    $('#dialog-content').innerHTML =
      `<div class="dialog-header"><h2 id="dialog-title">${title}</h2><button class="dialog-close icon-button" data-action="close-dialog" aria-label="${t('关闭')}">${icon('close')}</button></div><div class="dialog-body">${body}</div>${footer ? `<div class="dialog-footer">${footer}</div>` : ''}`;
  }, options);
}
export function closeDialog(preserveEntry = false) {
  dialogs.close({ reason: preserveEntry ? 'complete' : 'user' });
}
export function leaveEntry() {
  dialogs.leave();
}
export function formError(message) {
  const e = $('#form-error');
  if (e && (!e.closest('dialog') || e.closest('dialog').open)) {
    e.textContent = message;
    e.hidden = false;
  } else toast(message);
}
export function errorSlot() {
  return '<p class="form-error" id="form-error" role="alert" hidden></p>';
}
export async function finishSave(success, preferredId, isCurrent = null) {
  if (isCurrent && !isCurrent()) return false;
  closeDialog(Boolean(isCurrent));
  try {
    const loaded = await loadData(preferredId, isCurrent || undefined);
    if (isCurrent && (!isCurrent() || !loaded)) return false;
    toast(success);
    return true;
  } catch {
    if (!isCurrent || isCurrent())
      toast(t('已保存，但刷新失败。请刷新账本查看最新记录，无需重复提交。'));
  }
}
let submittingForms = 0,
  languageWasDisabled = false;
export async function submitForm(event, action, isCurrent = () => true) {
  event.preventDefault();
  const form = event.target,
    button = event.submitter || form.querySelector('[type="submit"]');
  if (form.dataset.submitting === 'true' || button?.disabled || !isCurrent()) return;
  form.dataset.submitting = 'true';
  const languagePicker = $('#language-picker');
  if (submittingForms++ === 0) {
    languageWasDisabled = languagePicker.disabled;
    languagePicker.disabled = true;
  }
  if (button) {
    button.disabled = true;
    button.dataset.label = button.textContent;
    button.textContent = t('正在保存…');
  }
  saving++;
  ++dataGeneration;
  try {
    await action(new FormData(event.target));
  } catch (e) {
    if (isCurrent()) formError(errorMessage(e));
  } finally {
    form.dataset.submitting = 'false';
    saving--;
    autoSync?.wake();
    if (--submittingForms === 0) languagePicker.disabled = languageWasDisabled;
    if (button) {
      button.disabled = false;
      button.textContent = button.dataset.label;
    }
  }
}

export function confirmAction(
  title,
  text,
  buttonLabel,
  action,
  success = t('已撤销，原记录和更正记录均已保留。'),
) {
  openDialog(
    title,
    `<p>${text}</p>${errorSlot()}<form id="confirm-form"><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('返回')}</button><button class="button primary" type="submit">${buttonLabel}</button></div></form>`,
  );
  $('#confirm-form').addEventListener('submit', (event) =>
    submitForm(event, async () => {
      await action();
      await finishSave(success);
    }),
  );
}
export async function refreshSnapshotOnly() {
  const generation = ++dataGeneration;
  loadingData++;
  try {
    const snapshot = await state.store.loadLedger(state.snapshot.ledger.id);
    if (generation === dataGeneration) state.snapshot = snapshot;
  } finally {
    loadingData = Math.max(0, loadingData - 1);
  }
}
export async function copyText(text, success = t('已复制。')) {
  try {
    await navigator.clipboard.writeText(text);
    toast(success);
  } catch {
    formError(t('浏览器未允许复制，请选中文本手动复制。'));
    const field = $('#statement-text') || $('#invite-url') || $('#recovery-code-value');
    field?.focus();
    field?.select();
  }
}
export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  // Some browsers only honour the download name for links in the document.
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
