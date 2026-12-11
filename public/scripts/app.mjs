// Entry point for app.html: startup, the shared click handler that routes
// data-action buttons to the page modules, and window-level listeners.
import { openFxPosting } from './fx-posting-view.mjs';
import { currentSession, createApiStore, apiRequest } from './api-store.mjs';
import { installReceiptLoader } from './api-config.mjs';
import { registerServiceWorker } from './pwa.mjs';
import { t, setLanguage, translatePage } from './i18n.mjs';
import { createStore } from './ledger-store.mjs';
import { openReceiptViewer, closeReceiptViewer } from './receipt-viewer.mjs';
import { openMembershipChange, showDepartedStatements } from './membership-view.mjs';
import { openNetSettlement } from './net-settlement-view.mjs';
import { tripSummary, shareTripCard } from './trip-mode.mjs';
import { openIncomeDialog, openBudgetDialog, openYearDialog, shiftMonth } from './family-view.mjs';
import {
  $,
  escape,
  params,
  demo,
  state,
  draftStore,
  icon,
  money,
  memberName,
  canReceive,
  ledgerDate,
  toast,
  errorMessage,
} from './app-state.mjs';
import {
  lastActivity,
  activeEditor,
  autoSync,
  noteActivity,
  bumpDataGeneration,
  showStartupError,
  showSignIn,
  loadData,
  startAutoSync,
  render,
  openDialog,
  closeDialog,
  leaveEntry,
  errorSlot,
  finishSave,
  submitForm,
  confirmAction,
  downloadBlob,
} from './app-shell.mjs';
import { renderPendingTasks } from './overview-page.mjs';
import { currentDraftScope } from './expenses-page.mjs';
import {
  newExpense,
  showExpense,
  refundDialog,
  reverseRefundDialog,
  showHistory,
} from './expense-dialogs.mjs';
import { paymentDialog, batchPaymentDialog } from './settlements-page.mjs';
import { newMember, editMember, showMemberDetail, invitationDialog } from './members-page.mjs';
import { personalLedger } from './personal-page.mjs';
import {
  projectSettings,
  endTrip,
  newLedger,
  shareDialog,
  showArchivedLedgers,
  changeLedgerStatus,
  importDialog,
  timeZoneDialog,
  ledgerOptions,
} from './ledger-settings.mjs';
import { showInvitation, renderInvitation } from './invitation-page.mjs';
import {
  recoveryCodeDialog,
  accountSettings,
  paymentCodes,
  smartEntry,
  reminderSettings,
  accountDialog,
} from './account-page.mjs';

async function start() {
  installReceiptLoader();
  registerServiceWorker();
  $('.brand').href = demo ? 'app.html?demo=1' : 'app.html';
  const accountButton = document.createElement('button');
  accountButton.className = 'icon-button';
  accountButton.dataset.action = 'account';
  accountButton.dataset.i18nAriaLabel = '登录与账号';
  accountButton.setAttribute('aria-label', t('登录与账号'));
  accountButton.innerHTML = icon('people');
  $('.topbar-actions').append(accountButton);
  const ledgerButton = document.createElement('button');
  ledgerButton.className = 'icon-button';
  ledgerButton.dataset.action = 'ledger-options';
  ledgerButton.setAttribute('aria-label', t('账本选项'));
  ledgerButton.dataset.i18nAriaLabel = '账本选项';
  ledgerButton.innerHTML = icon('book');
  $('.topbar-actions').prepend(ledgerButton);
  try {
    let user;
    if (!demo) ({ user } = await currentSession());
    if (!demo && !user) {
      showSignIn();
      return;
    }
    const visitor =
      demo && params.has('invite') ? { uid: 'demo-guest', displayName: t('新成员') } : undefined;
    state.store = demo ? createStore({ mode: 'demo', user: visitor }) : createApiStore(user);
    $('#account-name').textContent = state.store.currentUser.displayName || t('我的账号');
    $('.avatar-self').textContent = Array.from(state.store.currentUser.displayName || t('我'))[0];
    if (params.has('invite')) {
      await showInvitation(params.get('invite'));
      return;
    }
    await loadData();
  } catch (error) {
    state.startupError = error;
    showStartupError();
  } finally {
    state.starting = false;
    if (state.store?.mode === 'api') startAutoSync();
  }
}

document.addEventListener('click', async (event) => {
  const el = event.target.closest('button,a');
  if (!el) return;
  if (el.dataset.paymentCodeMember) {
    paymentCodes.show(state.snapshot.ledger.id, el.dataset.paymentCodeMember, el.dataset.amount);
    return;
  }
  if (el.dataset.viewReceipt) {
    openReceiptViewer(el.dataset.viewReceipt, el.dataset.receiptName, el);
    return;
  }
  if (el.dataset.memberDetail) {
    showMemberDetail(el.dataset.memberDetail);
    return;
  }
  if (el.dataset.familyMonth) {
    state.familyMonth = shiftMonth(state.familyMonth, Number(el.dataset.familyMonth));
    render();
    return;
  }
  if (el.dataset.familyYear) {
    openYearDialog({ state, openDialog, money, escape }, el.dataset.familyYear);
    return;
  }
  if (el.dataset.removeIncome) {
    const incomeId = el.dataset.removeIncome;
    confirmAction(
      t('删除这条收入？'),
      t('删除后不会保留记录，本月结余会相应减少。'),
      t('删除收入'),
      () => state.store.removeIncome(state.snapshot.ledger.id, incomeId),
      t('收入已删除。'),
    );
    return;
  }
  if (el.dataset.netCommand) {
    openNetSettlement(el.dataset.netCommand, el.dataset.netSubject, {
      state,
      openDialog,
      submitForm,
      finishSave,
      errorSlot,
      money,
      memberName,
      escape,
    });
    return;
  }
  if (el.dataset.batchFrom) {
    batchPaymentDialog(
      el.dataset.batchFrom,
      el.dataset.batchTo,
      el.dataset.responseId
        ? { id: el.dataset.responseId, amountCents: Number(el.dataset.responseAmount) }
        : null,
    );
    return;
  }
  if (el.dataset.memberStatus) {
    const id = state.snapshot.ledger.id,
      status = el.dataset.memberStatus;
    confirmAction(
      status === 'inactive' ? t('停用成员？') : t('恢复成员？'),
      status === 'inactive'
        ? t('不再参与新账单；旧账、未结金额及已加入账号的查看权限保留。')
        : t('恢复后可以再次参与新账单。'),
      t('确认'),
      () => state.store.setMemberStatus(id, el.dataset.memberId, status),
      t('成员状态已更新。'),
    );
    return;
  }
  if (el.dataset.revokeInvite) {
    confirmAction(
      t('撤销邀请？'),
      t('这个链接将不能再用于认领。'),
      t('确认'),
      () => state.store.revokeInvite(state.snapshot.ledger.id, el.dataset.revokeInvite),
      t('邀请已撤销。'),
    );
    return;
  }
  if (el.dataset.rejectClaim) {
    confirmAction(
      t('拒绝这份申请？'),
      t('不会将这位申请人的账号关联到成员。'),
      t('确认'),
      () =>
        state.store.rejectClaim(state.snapshot.ledger.id, el.dataset.rejectClaim, el.dataset.uid),
      t('申请已拒绝。'),
    );
    return;
  }
  if (el.dataset.reverseBatch) {
    const id = state.snapshot.ledger.id;
    confirmAction(
      t('撤销整笔还款？'),
      t('这次转账对应的所有抵扣会一起撤销，原记录仍会保留。'),
      t('确认撤销'),
      () => state.store.reversePaymentBatch(id, el.dataset.reverseBatch),
    );
    return;
  }
  if (el.dataset.editMember) {
    editMember(el.dataset.editMember);
    return;
  }
  if (el.dataset.editExpense) {
    const expense = state.snapshot.expenses.find((row) => row.id === el.dataset.editExpense);
    if (expense) newExpense({ initial: expense, expenseId: expense.id });
    return;
  }
  if (el.dataset.expenseHistory) {
    showHistory(el.dataset.expenseHistory);
    return;
  }
  if (el.dataset.settlementScope) {
    state.settlementScope = el.dataset.settlementScope;
    render();
    return;
  }
  if (el.dataset.view) {
    leaveEntry();
    state.view = el.dataset.view;
    location.hash = state.view;
    render();
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }
  if (el.dataset.ledger) {
    await selectLedger(el.dataset.ledger);
    return;
  }
  if (el.dataset.expense) {
    showExpense(el.dataset.expense);
    return;
  }
  if (el.dataset.refund) {
    refundDialog(el.dataset.refund);
    return;
  }
  if (el.dataset.fxPosting) {
    openFxPosting(state, el.dataset.fxPosting, {
      openDialog,
      submitForm,
      finishSave,
      canReceive,
      escape,
    });
    return;
  }
  if (el.dataset.reverseRefund) {
    reverseRefundDialog(el.dataset.refundExpense, el.dataset.reverseRefund);
    return;
  }
  if (el.dataset.payment) {
    paymentDialog(el.dataset.payment, el.dataset.member, el.dataset.to);
    return;
  }
  if (el.dataset.inviteMember) {
    el.disabled = true;
    await invitationDialog(el.dataset.inviteMember);
    el.disabled = false;
    return;
  }
  if (el.dataset.filter) {
    if (el.dataset.filter === 'open') state.expenseFilters.status = 'open';
    else state.filter = el.dataset.filter;
    render();
    return;
  }
  if (el.dataset.pending) {
    state.view = 'expenses';
    state.expenseTab = el.dataset.pending;
    location.hash = 'expenses';
    render();
    return;
  }
  if (el.dataset.expenseTab) {
    state.expenseTab = el.dataset.expenseTab;
    render();
    return;
  }
  if (el.dataset.resumeDraft || el.dataset.discardDraft) {
    try {
      const key = el.dataset.resumeDraft || el.dataset.discardDraft,
        record = await draftStore.get(key);
      if (!record || record.scope !== currentDraftScope()) return;
      if (el.dataset.resumeDraft) await newExpense(record.options, record);
      else
        confirmAction(
          t('放弃这份草稿？'),
          t('尚未提交的内容和附件将从此设备移除，已保存账单不受影响。'),
          t('放弃草稿'),
          () => draftStore.remove(key, record.revision),
          t('草稿已移除。'),
        );
    } catch (error) {
      toast(errorMessage(error));
    }
    return;
  }
  if (el.dataset.templateFromExpense) {
    newExpense({
      templateMode: true,
      sourceExpenseId: el.dataset.templateFromExpense,
      initial: state.snapshot.expenses.find((e) => e.id === el.dataset.templateFromExpense),
    });
    return;
  }
  if (el.dataset.useTemplate || el.dataset.editTemplate || el.dataset.confirmTemplate) {
    const id = el.dataset.useTemplate || el.dataset.editTemplate || el.dataset.confirmTemplate,
      template = state.snapshot.templates.find((row) => row.id === id);
    if (template)
      newExpense({
        initial: template,
        templateMode: Boolean(el.dataset.editTemplate),
        templateId: el.dataset.editTemplate,
        sourceTemplateId: el.dataset.useTemplate,
        occurrence: el.dataset.confirmTemplate ? { date: el.dataset.occurrenceDate } : undefined,
      });
    return;
  }
  if (el.dataset.skipTemplate) {
    confirmAction(
      t('跳过本期账单？'),
      t('本期不会计入支出，下一期仍按计划生成。'),
      t('跳过本期'),
      () =>
        state.store.skipOccurrence(
          state.snapshot.ledger.id,
          el.dataset.skipTemplate,
          el.dataset.occurrenceDate,
        ),
      t('本期已跳过。'),
    );
    return;
  }
  if (el.dataset.templateStatus) {
    const change = () =>
      state.store.setTemplateStatus(
        state.snapshot.ledger.id,
        el.dataset.templateId,
        el.dataset.templateStatus,
      );
    if (el.dataset.templateStatus === 'archived') {
      confirmAction(
        t('归档这个模板？'),
        t('归档后停止生成待确认账单，已有账单会保留。'),
        t('归档'),
        change,
        t('模板已归档。'),
      );
      return;
    }
    el.disabled = true;
    try {
      await change();
      await loadData();
      toast(t('周期状态已更新。'));
    } catch (error) {
      toast(errorMessage(error));
    } finally {
      el.disabled = false;
    }
    return;
  }
  if (el.dataset.reversePayment) {
    const p = state.snapshot.payments.find((p) => p.id === el.dataset.reversePayment);
    confirmAction(
      t('撤销这笔收款？'),
      t('将撤销 {name} 还款 {amount} 的确认，恢复相应待收金额，并保留更正记录。', {
        name: escape(memberName(p.fromMemberId)),
        amount: money(p.amountCents),
      }),
      t('确认撤销'),
      () => state.store.reversePayment(state.snapshot.ledger.id, p.id),
    );
    return;
  }
  if (el.dataset.closeResponse) {
    el.disabled = true;
    try {
      await apiRequest(
        `/api/ledgers/${encodeURIComponent(state.snapshot.ledger.id)}/statement-responses/${encodeURIComponent(el.dataset.closeResponse)}/close`,
        { method: 'POST', body: {} },
      );
      renderPendingTasks();
    } catch (error) {
      el.disabled = false;
      toast(errorMessage(error));
    }
    return;
  }
  if (el.dataset.reverseJoint) {
    const parts = state.snapshot.expenses.filter((e) => e.joint?.id === el.dataset.reverseJoint);
    confirmAction(
      t('撤销整笔共同付款？'),
      t('「{title}」的 {count} 个付款部分都将不再计入余额。', {
        title: escape(parts[0]?.title || ''),
        count: parts.length,
      }),
      t('撤销账单'),
      () => state.store.reverseJointExpense(state.snapshot.ledger.id, el.dataset.reverseJoint),
    );
    return;
  }
  if (el.dataset.reverseExpense) {
    const e = state.snapshot.expenses.find((e) => e.id === el.dataset.reverseExpense);
    confirmAction(
      t('撤销这笔账单？'),
      t('「{title}」将不再计入余额。已有关联还款时，需要先撤销对应收款记录。', {
        title: escape(e.title),
      }),
      t('撤销账单'),
      () => state.store.reverseExpense(state.snapshot.ledger.id, e.id),
    );
    return;
  }
  if (el.dataset.approve) {
    confirmAction(
      t('确认这位伙伴的身份'),
      t('确认申请人是你邀请的本人后，再将临时成员的账目关联到这个账号。'),
      t('确认并批准'),
      async () => {
        await state.store.approveClaim(el.dataset.approve, el.dataset.uid);
      },
      t('认领已批准，伙伴可以用自己的账号共同记账了。'),
    );
    return;
  }
  const action = el.dataset.action;
  if (action === 'close-dialog') closeDialog();
  if (action === 'project-settings') projectSettings();
  if (action === 'trip-share')
    try {
      const result = await shareTripCard(tripSummary(state.snapshot, ledgerDate()), {
        t,
        money,
        downloadBlob,
      });
      if (result === 'downloaded') toast(t('旅行小结图片已保存。'));
    } catch (error) {
      toast(errorMessage(error));
    }
  if (action === 'trip-end') endTrip();
  if (action?.startsWith('family-')) {
    const familyDeps = {
      state,
      openDialog,
      submitForm,
      finishSave,
      errorSlot,
      escape,
      money,
      today: ledgerDate(),
    };
    if (action === 'family-income') openIncomeDialog(familyDeps);
    if (action === 'family-budgets') openBudgetDialog(familyDeps);
    if (action === 'family-year') openYearDialog(familyDeps, state.familyMonth.slice(0, 4));
  }
  if (action === 'personal-ledger') await personalLedger();
  if (action === 'my-statement') shareDialog(true);
  if (action === 'departed-statements')
    await showDepartedStatements(state.store, openDialog, escape);
  if (action === 'transfer-ownership' || action === 'leave-ledger')
    openMembershipChange({
      store: state.store,
      snapshot: state.snapshot,
      transfer: action === 'transfer-ownership',
      escape,
      openDialog,
      errorSlot,
      submitForm,
      finishSave,
      onLeft: (id) => {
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
        history.replaceState(null, '', url);
        render();
      },
    });
  if (action === 'ledger-options') ledgerOptions();
  if (action === 'archived-ledgers') showArchivedLedgers();
  if (action === 'archive-ledger') changeLedgerStatus('archived');
  if (action === 'restore-ledger') changeLedgerStatus('active');
  if (action === 'toggle-expense-filters') {
    const panel = $('#advanced-expense-filters');
    state.filtersExpanded = panel.hidden;
    panel.hidden = !state.filtersExpanded;
    el.setAttribute('aria-expanded', String(state.filtersExpanded));
    el.textContent = t(state.filtersExpanded ? '收起筛选' : '更多筛选');
    return;
  }
  if (action === 'clear-expense-filters') {
    state.search = '';
    state.filter = 'all';
    state.expenseFilters = { memberId: '', memberRole: 'any', from: '', to: '', status: 'all' };
    render();
    $('#expense-search')?.focus();
  }
  if (action === 'new-ledger') newLedger();
  if (action === 'new-member') newMember();
  if (action === 'new-expense') newExpense();
  if (action === 'smart-entry') smartEntry.open();
  if (action === 'new-template') newExpense({ templateMode: true });
  if (action === 'toggle-archived') {
    state.showArchived = !state.showArchived;
    render();
  }
  if (action === 'share') shareDialog();
  if (action === 'import-ledger') importDialog();
  if (action === 'ledger-timezone') timeZoneDialog();
  if (action === 'recovery-code') recoveryCodeDialog();
  if (action === 'account-profile') accountSettings.profile();
  if (action === 'account-password') accountSettings.password();
  if (action === 'account-verify') accountSettings.verifyEmail();
  if (action === 'account-export') accountSettings.exportData();
  if (action === 'account-signout-all') accountSettings.signOutEverywhere();
  if (action === 'account-delete') accountSettings.deleteAccount();
  if (action === 'account-payment-codes') paymentCodes.manage();
  if (action === 'account-reminders') reminderSettings.open();
  if (action === 'account') accountDialog();
  if (action === 'refresh') {
    el.disabled = true;
    try {
      if (params.has('invite') && !state.inviteAccepted) await showInvitation(params.get('invite'));
      else await loadData();
      toast(t('账本已刷新。'));
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      el.disabled = false;
    }
  }
});
async function selectLedger(id) {
  closeDialog();
  if (state.view === 'personal') state.view = 'overview';
  try {
    await loadData(id);
    window.scrollTo({ top: 0, behavior: 'instant' });
  } catch (error) {
    toast(errorMessage(error));
  }
}
$('#ledger-picker').addEventListener('change', (event) => {
  if (event.target.value === '__import__') {
    render();
    importDialog();
    return;
  }
  if (event.target.value === '__new__') {
    event.target.value = state.snapshot?.ledger.id || '';
    newLedger();
  } else selectLedger(event.target.value);
});
window.addEventListener('hashchange', () => {
  leaveEntry();
  if (!params.has('invite') || state.inviteAccepted) {
    state.view = location.hash.slice(1) || 'overview';
    if (state.store) render();
  }
});
window.addEventListener('popstate', leaveEntry);
$('#language-picker').addEventListener('change', (event) => setLanguage(event.target.value));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) activeEditor?.flush();
  else noteActivity();
  autoSync?.wake();
});
document.addEventListener('focusout', () => autoSync?.wake());
window.addEventListener('online', () => autoSync?.wake());
let offlineNoticeShown = false;
window.addEventListener('bill-splitter-offline-data', () => {
  if (offlineNoticeShown) return;
  offlineNoticeShown = true;
  toast(t('当前离线，显示的是上次同步的数据。联网后再保存修改。'));
});
window.addEventListener('online', () => (offlineNoticeShown = false));
// Activity after a quiet period refreshes at once instead of waiting out the
// longer idle interval.
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'])
  window.addEventListener(
    type,
    () => {
      const wasIdle = Date.now() - lastActivity >= 60_000;
      noteActivity();
      if (wasIdle) autoSync?.wake();
    },
    { passive: true, capture: true },
  );
window.addEventListener('focus', () => autoSync?.wake());
window.addEventListener('pagehide', () => {
  leaveEntry();
  activeEditor?.flush();
  bumpDataGeneration();
  autoSync?.stop();
});
window.addEventListener('pageshow', () => {
  if (!state.starting && state.store?.mode === 'api') startAutoSync();
});
document.addEventListener('languagechange', () => {
  const claimName = $('#claim-form input[name="name"]')?.value;
  translatePage();
  $('#toast').hidden = true;
  if (state.startupError) {
    showStartupError();
    return;
  }
  if (state.starting) return;
  if (state.store) {
    $('#account-name').textContent = state.store.currentUser.displayName || t('我的账号');
    $('.avatar-self').textContent = Array.from(state.store.currentUser.displayName || t('我'))[0];
    if (params.has('invite') && !state.inviteAccepted && state.invitation) {
      renderInvitation(params.get('invite'));
      if (claimName !== undefined && $('#claim-form input[name="name"]'))
        $('#claim-form input[name="name"]').value = claimName;
    } else render();
  } else showSignIn();
});
translatePage();
start();
