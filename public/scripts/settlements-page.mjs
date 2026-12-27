// Settlements page with the single and batch payment dialogs.
import { paymentSubmission, pendingBatchPayments } from './payment-submission.mjs';
import { apiRequest } from './api-store.mjs';
import { paymentCodeSlot } from './payment-codes.mjs';
import { t } from './i18n.mjs';
import { parseMoney, remainingBetween } from './ledger-core.mjs';
import { settlementGroups, repaymentPlan, paymentGroups } from './settlement-plans.mjs';
import { suggestedTransfersMarkup } from './suggested-transfers.mjs';
import {
  netOffersMarkup,
  netJournalMarkup,
  paymentReversalMarkup,
} from './net-settlement-view.mjs';
import {
  $,
  escape,
  demo,
  state,
  icon,
  money,
  memberName,
  mine,
  archived,
  canReceive,
  receiptAction,
  activeExpenses,
  localDate,
  amountText,
  avatar,
  dateText,
  errorMessage,
  empty,
  heading,
  newExpenseButton,
  sortedPayments,
} from './app-state.mjs';
import {
  dialogRefresh,
  setDialogRefresh,
  confirmAction,
  openDialog,
  errorSlot,
  finishSave,
  submitForm,
  refreshSnapshotOnly,
} from './app-shell.mjs';
import { balanceLabel } from './overview-page.mjs';

export function settlementsView() {
  const myId = mine()?.id,
    all = state.settlementScope === 'all';
  const ledgerGroups = settlementGroups(activeExpenses());
  const groups = ledgerGroups
      .filter((g) => all || g.fromMemberId === myId || g.toMemberId === myId)
      .sort((a, b) => Number(b.fromMemberId === myId) - Number(a.fromMemberId === myId)),
    payments = paymentGroups(sortedPayments()).filter(
      (p) => all || p.fromMemberId === myId || p.toMemberId === myId,
    );
  const pendingBatches = pendingBatchPayments(state.store, state.snapshot.ledger.id);
  const pendingMarkup = pendingBatches
    .map(
      ({ payload: p }) =>
        `<div class="payment-record" data-pending-batch-from="${escape(p.fromMemberId)}" data-pending-batch-to="${escape(p.toMemberId)}"><p>${t('上次收款结果待核实')} · ${escape(memberName(p.fromMemberId))} → ${escape(memberName(p.toMemberId))} · ${money(p.amountCents)}</p><button class="button secondary" data-batch-from="${escape(p.fromMemberId)}" data-batch-to="${escape(p.toMemberId)}">${t('核实上次收款')}</button></div>`,
    )
    .join('');
  return (
    heading(
      t('结算'),
      '',
      `<button class="button secondary" data-action="my-statement">${icon('share')}${t('我的结算单')}</button><button class="button secondary" data-action="share">${t('分享结算单')}</button>${newExpenseButton()}`,
    ) +
    pendingMarkup +
    `<div class="settlement-scope" role="group" aria-label="${t('统计口径')}">${[
      ['mine', '我的往来'],
      ['all', '全部往来'],
    ]
      .map(
        ([id, label]) =>
          `<button class="chip ${(all ? id === 'all' : id === 'mine') ? 'active' : ''}" data-settlement-scope="${id}" aria-pressed="${all ? id === 'all' : id === 'mine'}">${t(label)}</button>`,
      )
      .join('')}</div>` +
    netOffersMarkup(groups, state.snapshot, state.store, { memberName, money, escape }) +
    `<div class="overview-grid"><div class="main-column"><section class="panel"><div class="section-heading"><h2>${t('待结清')}</h2><span class="count-label">${t('{count}笔往来', { count: groups.length })}</span></div>${groups.length ? groups.map((group, index) => `${!all && (index === 0 || (groups[index - 1].fromMemberId === myId) !== (group.fromMemberId === myId)) ? `<h3>${t(group.fromMemberId === myId ? '我要付给谁' : '谁需要付给我')}</h3>` : ''}<div class="settlement-group"><div class="settlement-row">${avatar(group.fromMemberId)}<div class="member-info"><strong>${escape(memberName(group.fromMemberId))} → ${escape(memberName(group.toMemberId))}</strong><small>${t('{count}笔账单', { count: group.expenses.length })}</small></div><strong class="settlement-amount">${money(group.totalCents)}</strong>${!demo && group.fromMemberId === myId ? paymentCodeSlot(escape(group.toMemberId), escape(money(group.totalCents))) : ''}${canReceive(group.expenses[0], group.toMemberId) ? `<button class="button secondary small-button" data-batch-from="${escape(group.fromMemberId)}" data-batch-to="${escape(group.toMemberId)}">${receiptAction(group.toMemberId)}</button>` : group.fromMemberId === myId && canReport() ? `<button class="button secondary small-button" data-report-paid="${escape(group.toMemberId)}">${t('我已转账')}</button>` : `<span class="badge neutral">${t('待收款人确认')}</span>`}</div><div data-notice-from="${escape(group.fromMemberId)}" data-notice-to="${escape(group.toMemberId)}" hidden></div><details><summary>${t('查看明细')}</summary>${group.expenses.map((e) => `<div class="settlement-line"><button class="text-link" data-expense="${escape(e.id)}">${escape(e.title)}</button><span>${escape(dateText(e.date))}</span><strong>${money(e.remainingCents)}</strong></div>`).join('')}</details></div>`).join('') : empty(t(all ? '这个账本已经结清' : '没有未结清的往来。'), all ? t('每一笔共同开销都已对上。') : '')}</section>
    ${all ? suggestedTransfersMarkup(ledgerGroups, { memberName, money, escape }) : ''}
    <section class="panel-quiet"><div class="section-heading"><h2>${t('还款流水')}</h2><span class="count-label">${t('{count}条记录', { count: payments.length })}</span></div>${
      payments.length
        ? payments
            .map((p) => {
              if (p.netSettlement)
                return netJournalMarkup(p, state.snapshot, state.store.currentUser.uid, {
                  memberName,
                  money,
                  escape,
                });
              const e = state.snapshot.expenses.find((e) => e.id === p.expenseId);
              return `<div class="payment-record"><div class="journal-row"><div><strong>${p.type === 'reversal' ? t('撤销收款') : `${escape(memberName(p.fromMemberId))} → ${escape(memberName(p.toMemberId))}`}</strong><small>${escape(dateText(p.date))} · ${t('{count}笔账单', { count: p.entries.length })}${p.type === 'payment' && p.note ? ' · ' + escape(p.note) : ''}</small></div><strong>${p.type === 'reversal' ? '−' : ''}${money(p.amountCents)}</strong>${p.reversedBy ? `<span class="badge neutral">${t('已撤销')}</span>` : p.type === 'payment' && e && canReceive(e, p.toMemberId) ? `<button class="text-link" ${p.batchId ? 'data-reverse-batch' : 'data-reverse-payment'}="${escape(p.id)}">${t('撤销')}</button>` : ''}</div><details><summary>${t('查看抵扣明细')}</summary>${p.entries.map((row) => `<div class="settlement-line"><button class="text-link" data-expense="${escape(row.expenseId)}">${escape(state.snapshot.expenses.find((e) => e.id === row.expenseId)?.title || t('账单'))}</button><strong>${money(row.amountCents)}</strong></div>`).join('')}</details></div>`;
            })
            .join('')
        : `<p class="muted">${t('记录部分或全部收款后，会生成一条可追溯的流水。')}</p>`
    }</section></div><aside class="side-column"><section class="panel"><div class="section-heading"><h2>${t('成员净余额')}</h2></div>${state.snapshot.members.map((m) => `<div class="member-row">${avatar(m.id)}<div class="member-info"><button class="text-link" data-member-detail="${escape(m.id)}">${escape(m.name)}</button></div><span class="member-amount">${balanceLabel(m.id)}</span></div>`).join('')}<p class="form-hint">${t('净余额用于核对，不会自动抵扣双方的原始账单。')}</p></section></aside></div>`
  );
}
const canReport = () => !demo && !archived() && state.store?.mode === 'api';
const responsesPath = (ledgerId) =>
  `/api/ledgers/${encodeURIComponent(ledgerId)}/statement-responses`;
// Shows open "I have paid" notices next to the debts they are about.
export async function renderPaidNotices() {
  const snapshot = state.snapshot,
    myId = mine()?.id;
  if (!canReport() || !myId || !document.querySelector('[data-notice-from]')) return;
  let responses, sent;
  try {
    ({ responses = [], sent = [] } = await apiRequest(responsesPath(snapshot.ledger.id)));
  } catch {
    return;
  }
  if (state.snapshot?.ledger.id !== snapshot.ledger.id || state.view !== 'settlements') return;
  for (const slot of document.querySelectorAll('[data-notice-from]')) {
    const { noticeFrom: from, noticeTo: to } = slot.dataset,
      about = (r) => r.kind === 'paid' && r.fromMemberId === from && r.toMemberId === to,
      own = from === myId,
      rows = (own ? sent : responses).filter(about);
    slot.hidden = !rows.length;
    slot.innerHTML = rows
      .map((r) => {
        const amount = money(r.amountCents);
        const message = own
          ? t('已告诉对方你转了 {amount}，等待对方确认收款。', { amount })
          : to === myId
            ? t('{name} 说已转来 {amount}。', { name: escape(memberName(from)), amount })
            : t('{from} 说已转给 {to} {amount}', {
                from: escape(memberName(from)),
                to: escape(memberName(to)),
                amount,
              });
        return `<p class="statement-reply">${message}${r.note ? ` · ${escape(r.note)}` : ''} ${own ? `<button class="text-link" data-close-response="${escape(r.id)}">${t('撤回')}</button>` : paidNoticeActions(r)}</p>`;
      })
      .join('');
    const report = slot.parentElement.querySelector('[data-report-paid]');
    if (report) report.hidden = rows.length > 0;
  }
}
// The receiver confirms the reported amount, or dismisses the notice.
export function paidNoticeActions(r) {
  return `<button class="text-link" data-response-id="${escape(r.id)}" data-response-amount="${r.amountCents}" data-batch-from="${escape(r.fromMemberId)}" data-batch-to="${escape(r.toMemberId)}">${receiptAction(r.toMemberId, '确认收到')}</button> <button class="text-link" data-close-response="${escape(r.id)}">${t('忽略')}</button>`;
}
export function reportPaidDialog(toMemberId) {
  const ledgerId = state.snapshot.ledger.id,
    group = settlementGroups(activeExpenses()).find(
      (g) => g.fromMemberId === mine()?.id && g.toMemberId === toMemberId,
    );
  if (!group) return;
  const name = escape(memberName(toMemberId));
  openDialog(
    t('告诉 {name} 你已转账', { name }),
    `<form id="report-paid-form"><p class="muted">${t('待付 {amount}', { amount: money(group.totalCents) })}</p><label class="form-field"><span class="field-label">${t('转了多少')}</span><input class="form-input amount-input" name="amount" inputmode="decimal" value="${amountText(group.totalCents)}" required autofocus></label><label class="form-field"><span class="field-label">${t('备注（选填）')}</span><input class="form-input" name="note" maxlength="200" placeholder="${t('例如：微信转账')}"></label><p class="form-hint">${t('这里不会真的转账，也不会直接改动账目。{name} 确认收到后，这笔才会结清。', { name })}</p>${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('告诉对方')}</button></div></form>`,
  );
  $('#report-paid-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await apiRequest(responsesPath(ledgerId), {
        method: 'POST',
        body: {
          toMemberId,
          amountCents: parseMoney(data.get('amount')),
          note: data.get('note').trim(),
        },
      });
      await finishSave(t('已告诉对方，等待确认收款。'));
    }),
  );
}
function manualReportHint() {
  return state.store?.mode === 'api'
    ? `<p class="form-hint">${t('付款人、收款人和金额都相同的待确认申报会一并确认。')}</p>`
    : '';
}
export function reversePaymentDialog(paymentId) {
  const { snapshot, store } = state;
  const payment = paymentGroups(snapshot.payments).find((p) => p.id === paymentId);
  if (!payment || payment.netSettlement || payment.reversedBy || payment.type !== 'payment') return;
  const batch = payment.batchId;
  const summary = paymentReversalMarkup(payment, snapshot.expenses, { memberName, money, escape });
  confirmAction(
    t(batch ? '撤销整笔还款？' : '撤销这笔收款？'),
    `${summary}<br><span class="muted">${t(batch ? '这次转账对应的所有抵扣会一起撤销，原记录仍会保留。' : '原收款记录和更正记录都会保留。')}</span>`,
    t('确认撤销'),
    () =>
      batch
        ? store.reversePaymentBatch(snapshot.ledger.id, batch)
        : store.reversePayment(snapshot.ledger.id, payment.id),
  );
}

function receiptLabels(toMemberId) {
  const delegated = toMemberId !== mine()?.id;
  return {
    title: receiptAction(toMemberId, '确认收到一笔还款'),
    amount: t(delegated ? '对方实收金额' : '本次实际收到'),
    submit: t(delegated ? '确认对方已收到' : '确认已收到'),
    hint: delegated
      ? t('请先与 {name} 核实到账。代为确认后会直接抵扣欠款，不会发起转账。', {
          name: memberName(toMemberId),
        })
      : '',
  };
}

export function paymentDialog(expenseId, fromId, toId) {
  const e = state.snapshot.expenses.find((e) => e.id === expenseId);
  if (!e) return;
  const remaining = remainingBetween(e, fromId, toId || e.payerMemberId);
  const reviewOf = (row) => ({
    toMemberId: toId || row.payerMemberId,
    expectedVersion: row.version || 1,
    expectedRemaining:
      row.status === 'reversed' ? 0 : remainingBetween(row, fromId, toId || row.payerMemberId),
  });
  const reviewed = reviewOf(e);
  let displayed = reviewed;
  const submission = paymentSubmission(
    state.store,
    state.snapshot.ledger.id,
    expenseId,
    fromId,
    'recordPayment',
    toId,
  );
  openDialog(
    receiptAction(reviewed.toMemberId, '确认收到一笔还款'),
    `<p class="payment-direction" id="payment-direction">${escape(memberName(fromId))} <span class="direction-arrow">→</span> ${escape(memberName(toId || e.payerMemberId))}</p><p class="muted" id="payment-outstanding">${escape(e.title)} · ${t('剩余待收 {amount}', { amount: money(remaining) })}</p><form id="payment-form"><label class="form-field"><span class="field-label" id="payment-amount-label"></span><input class="form-input amount-input" name="amount" inputmode="decimal" value="${amountText(remaining)}" required autofocus></label><div class="form-grid"><label class="form-field"><span class="field-label">${t('收款日期')}</span><input class="form-input" type="date" name="date" value="${localDate()}" required></label><label class="form-field"><span class="field-label">${t('备注（选填）')}</span><input class="form-input" name="note" maxlength="120" placeholder="${t('例如：微信转账，先还一部分')}"></label></div><p class="form-hint" id="payment-hint"></p>${manualReportHint()}${errorSlot()}<label id="payment-review-label" class="form-hint" hidden><input type="checkbox" id="payment-review"> ${t('已核对新的收款人和待收金额')}</label><div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit"></button></div></form>`,
  );
  const pendingUI = () => {
    const pending = submission.pending,
      form = $('#payment-form');
    for (const name of ['amount', 'date', 'note'])
      if (form.elements?.[name]) {
        form.elements[name].readOnly = Boolean(pending);
        if (pending)
          form.elements[name].value =
            name === 'amount'
              ? amountText(pending.payload.amountCents)
              : pending.payload[name] || '';
      }
    const labels = receiptLabels(pending?.payload.toMemberId ?? displayed.toMemberId);
    $('#dialog-title').textContent = labels.title;
    $('#payment-amount-label').textContent = labels.amount;
    $('#payment-hint').textContent =
      labels.hint || t('只记录已经收到的钱；支持部分还款，不会实际扣款或转账。');
    const button = form.querySelector?.('[type="submit"]');
    if (button) {
      button.textContent = pending ? t('核实本次收款结果') : labels.submit;
      button.dataset.label = button.textContent;
    }
    if (pending) {
      $('#payment-direction').textContent =
        `${memberName(fromId)} → ${memberName(pending.payload.toMemberId)}`;
      $('#payment-outstanding').textContent = t('本次收款 {amount}，保存结果待核实。', {
        amount: money(pending.payload.amountCents),
      });
      $('#payment-review-label').hidden = true;
    }
  };
  pendingUI();
  setDialogRefresh(() => {
    const latest = state.snapshot.expenses.find((row) => row.id === expenseId);
    if (!latest) return;
    const next = reviewOf(latest);
    $('#payment-direction').textContent = `${memberName(fromId)} → ${memberName(next.toMemberId)}`;
    $('#payment-outstanding').textContent =
      `${latest.title} · ${t('剩余待收 {amount}', { amount: money(next.expectedRemaining) })}`;
    if (JSON.stringify(next) !== JSON.stringify(displayed)) {
      $('#payment-review').checked = false;
      displayed = next;
    }
    $('#payment-review-label').hidden = JSON.stringify(displayed) === JSON.stringify(reviewed);
    pendingUI();
  });
  $('#payment-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      if (
        !submission.pending &&
        JSON.stringify(displayed) !== JSON.stringify(reviewed) &&
        !$('#payment-review').checked
      )
        throw new Error('收款信息已改变，请核对收款人和待收金额后重新确认。');
      const payload = submission.pending?.payload || {
        ...displayed,
        expenseId,
        fromMemberId: fromId,
        amountCents: parseMoney(data.get('amount')),
        date: data.get('date'),
        note: data.get('note').trim(),
      };
      try {
        await submission.submit(payload);
      } catch (error) {
        // Another member may have recorded a receipt while this form was open.
        // Keep the entered amount and never retry a financial write automatically.
        try {
          await refreshSnapshotOnly();
          dialogRefresh?.();
        } catch {
          /* Preserve the original write error if refreshing also fails. */
        }
        pendingUI();
        if (submission.pending && ![401, 403].includes(error.status))
          throw new Error('暂未确认本次收款是否保存。请核实结果，无需重新记一笔。');
        throw error;
      }
      await finishSave(t('已记录本次收款，剩余金额已更新。'));
    }),
  );
}
export function batchPaymentDialog(fromMemberId, toMemberId, response = null) {
  const store = state.store,
    ledgerId = state.snapshot.ledger.id;
  const submission = paymentSubmission(
    store,
    ledgerId,
    undefined,
    fromMemberId,
    'recordPaymentBatch',
    toMemberId,
  );
  let reviewed = structuredClone(state.snapshot),
    plan = null,
    busy = false;
  const group = settlementGroups(reviewed.expenses).find(
    (row) => row.fromMemberId === fromMemberId && row.toMemberId === toMemberId,
  );
  const pendingExpense = reviewed.expenses.find(
    (e) => e.id === submission.pending?.payload.allocations[0]?.expenseId,
  );
  const permissionExpense = submission.pending ? pendingExpense : group?.expenses[0];
  if (!permissionExpense || !canReceive(permissionExpense, toMemberId)) return;
  const labels = receiptLabels(toMemberId);
  openDialog(
    labels.title,
    `<p class="payment-direction">${escape(memberName(fromMemberId))} → ${escape(memberName(toMemberId))}</p><form id="batch-payment-form"><p id="batch-outstanding" class="muted"></p><label class="form-field"><span class="field-label">${labels.amount}</span><input class="form-input amount-input" name="amount" inputmode="decimal" value="${amountText(submission.pending?.payload.amountCents ?? response?.amountCents ?? group?.totalCents ?? 0)}" required autofocus></label><div class="form-grid"><label class="form-field"><span class="field-label">${t('收款日期')}</span><input class="form-input" name="date" type="date" value="${localDate()}" required></label><label class="form-field"><span class="field-label">${t('备注（选填）')}</span><input class="form-input" name="note" maxlength="120"></label></div><h3>${t('抵扣明细')}</h3><p class="form-hint">${t('按账单日期从早到晚抵扣，确认前请核对。')}</p>${response ? '' : manualReportHint()}<div id="batch-plan"></div>${labels.hint ? `<p class="form-hint">${escape(labels.hint)}</p>` : ''}${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('取消')}</button><button type="submit" class="button primary">${labels.submit}</button></div></form>`,
  );
  const form = $('#batch-payment-form'),
    button = form.querySelector('[type="submit"]');
  const preview = () => {
    const pending = submission.pending?.payload;
    for (const name of ['amount', 'date', 'note']) {
      form.elements[name].readOnly = Boolean(pending) || (name === 'amount' && Boolean(response));
      if (pending)
        form.elements[name].value =
          name === 'amount' ? amountText(pending.amountCents) : pending[name] || '';
    }
    button.dataset.label = pending ? t('核实本次收款结果') : labels.submit;
    button.textContent = busy ? t('正在保存…') : button.dataset.label;
    plan = null;
    const current = settlementGroups(reviewed.expenses).find(
      (row) => row.fromMemberId === fromMemberId && row.toMemberId === toMemberId,
    );
    $('#batch-outstanding').textContent = pending
      ? t('本次收款 {amount}，保存结果待核实。', { amount: money(pending.amountCents) })
      : t('剩余待收 {amount}', { amount: money(current?.totalCents || 0) });
    try {
      plan =
        pending?.allocations ||
        repaymentPlan(reviewed.expenses, {
          fromMemberId,
          toMemberId,
          amountCents: parseMoney(form.elements.amount.value),
        });
      $('#batch-plan').innerHTML = plan
        .map((row) => {
          const e = reviewed.expenses.find((e) => e.id === row.expenseId);
          return `<div class="settlement-line"><div><strong>${escape(e.title)}</strong><small>${escape(dateText(e.date))}</small></div><strong>${money(row.amountCents)}</strong><small>${t('抵扣后待付 {amount}', { amount: money(row.expectedRemaining - row.amountCents) })}</small></div>`;
        })
        .join('');
      button.disabled = false;
    } catch (error) {
      $('#batch-plan').innerHTML =
        `<p class="form-error" role="alert">${escape(errorMessage(error))}</p>`;
      button.disabled = true;
    }
  };
  form.elements.amount.addEventListener('input', () => {
    preview();
    if (busy) button.disabled = true;
    $('#form-error').hidden = true;
  });
  preview();
  form.addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      if (!plan) throw new Error('请先核对抵扣明细。');
      const payload = {
        fromMemberId,
        toMemberId,
        amountCents: parseMoney(data.get('amount')),
        date: data.get('date'),
        note: data.get('note').trim(),
        allocations: plan,
        ...(response ? { statementResponseId: response.id } : {}),
      };
      try {
        busy = true;
        const request = submission.submit(payload);
        preview();
        button.disabled = true;
        await request;
      } catch (error) {
        if (error.status === 409 || error.statusCode === 409) {
          reviewed = await store.loadLedger(ledgerId);
          preview();
        }
        throw error;
      } finally {
        busy = false;
        preview();
        if (!submission.pending && state.store === store && state.snapshot?.ledger.id === ledgerId)
          document.querySelectorAll('[data-pending-batch-from]').forEach((row) => {
            if (
              row.dataset.pendingBatchFrom === fromMemberId &&
              row.dataset.pendingBatchTo === toMemberId
            )
              row.remove();
          });
      }
      await finishSave(t('已记录本次收款，剩余金额已更新。'));
    }),
  );
}
