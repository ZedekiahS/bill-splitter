import { registerMessages, t } from './i18n.mjs';
import { canApproveNetSettlement, netSettlementPlan, matchesNetPlan } from './net-settlement.mjs';
import { paymentGroups, reversalChanges } from './settlement-plans.mjs';
import { paymentSubmission, pendingNetSettlements } from './payment-submission.mjs';

registerMessages({
  双向净额结算: 'Settle mutual debts',
  '双方各抵扣 {offset}，实际转账 {cash}。':
    'Offset {offset} in each direction. Actual transfer: {cash}.',
  核对并结清: 'Review and settle',
  代确认收款并结清: 'Settle for payee',
  '请先与 {name} 核实已收到 {cash}。代为确认后，双方欠款将一并结清。':
    'Check that {name} received {cash} before confirming on their behalf. This settles both debts.',
  撤销整笔净额结算: 'Reverse net settlement',
  撤回我的确认: 'Withdraw my approval',
  等待另一方或账主确认: 'Waiting for the other member or the owner',
  '等额互抵，无需转账。': 'The debts cancel out. No transfer is needed.',
  确认实际转账已收到: 'Confirm the transfer was received',
  确认互抵: 'Approve offset',
  核实上次操作: 'Check previous operation',
  '已提交确认，等待另一方。': 'Approval saved. Waiting for the other member.',
  '双方欠款已结清。': 'Both debts have been settled.',
  '双方欠款已恢复。': 'Both debts have been restored.',
  '已撤回确认。': 'Approval withdrawn.',
  '撤销后，{from} → {to} 的待收金额由 {before} 变为 {after}。':
    'After reversal, the amount {from} owes {to} changes from {before} to {after}.',
  '撤销后，双方的待收金额不变。': 'Neither outstanding amount changes after reversal.',
  '仅撤回这次待处理的确认。': 'Withdraw this pending approval.',
  实际转账: 'Actual transfer',
  已撤销双向净额结算: 'Reversed net settlement',
});

const record = 'recordNetSettlement';
const reverse = 'reverseNetSettlement';
const withdraw = 'withdrawNetSettlement';
const pairKey = (a, b) => JSON.stringify([a, b].sort());

function canConfirm(snapshot, uid, from, to, cash) {
  if (snapshot.ledger.status === 'archived') return false;
  return canApproveNetSettlement(
    snapshot.ledger.ownerUid,
    uid,
    snapshot.members.find((m) => m.id === from),
    snapshot.members.find((m) => m.id === to),
    cash,
  );
}

function confirmsForPayee(snapshot, uid, toMemberId, cash) {
  return (
    cash > 0 &&
    snapshot.ledger.ownerUid === uid &&
    !snapshot.members.some((m) => m.id === toMemberId && m.uid === uid)
  );
}

function button(command, subject, label, escape) {
  return `<button class="button secondary small-button" data-net-command="${command}" data-net-subject="${escape(subject)}">${t(label)}</button>`;
}

function approvalAction(command, subject, label, approval, snapshot, uid, escape) {
  if (approval?.approvedByUid !== uid || snapshot.ledger.ownerUid === uid)
    return button(command, subject, label, escape);
  return `<span class="badge neutral">${t('等待另一方或账主确认')}</span> ${button(withdraw, approval.id, '撤回我的确认', escape)}`;
}

export function netOffersMarkup(groups, snapshot, store, { memberName, money, escape }) {
  const { ledger } = snapshot,
    uid = store.currentUser.uid,
    pairs = new Map(),
    rows = [],
    visible = new Set();
  for (const g of groups) {
    const key = pairKey(g.fromMemberId, g.toMemberId),
      other = pairs.get(key);
    if (!other) {
      pairs.set(key, g);
      continue;
    }
    const forward =
      other.totalCents > g.totalCents ||
      (other.totalCents === g.totalCents && other.fromMemberId < g.fromMemberId)
        ? other
        : g;
    const cash = Math.abs(g.totalCents - other.totalCents),
      offset = Math.min(g.totalCents, other.totalCents);
    const approval = ledger.netApprovals?.find(
      (a) => a.action === 'record' && pairKey(a.fromMemberId, a.toMemberId) === key,
    );
    const names = [forward.fromMemberId, forward.toMemberId].map((id) => escape(memberName(id)));
    const summary = t('双方各抵扣 {offset}，实际转账 {cash}。', {
      offset: money(offset),
      cash: money(cash),
    });
    let action = '';
    if (canConfirm(snapshot, uid, forward.fromMemberId, forward.toMemberId, cash)) {
      // A changed expense requires a fresh review, including by an earlier approver.
      const current =
        approval &&
        matchesNetPlan(netSettlementPlan(snapshot.expenses, ...JSON.parse(key)), approval.plan);
      action = approvalAction(
        record,
        key,
        confirmsForPayee(snapshot, uid, forward.toMemberId, cash)
          ? '代确认收款并结清'
          : '核对并结清',
        current ? approval : null,
        snapshot,
        uid,
        escape,
      );
      if (current && approval.approvedByUid === uid) visible.add(approval.id);
    }
    rows.push(
      `<div class="payment-record"><strong>${names.join(cash ? ' → ' : ' ↔ ')}</strong><p>${summary}</p>${action}</div>`,
    );
  }
  if (ledger.status !== 'archived')
    for (const approval of ledger.netApprovals || []) {
      if (
        approval.action !== 'record' ||
        approval.approvedByUid !== uid ||
        visible.has(approval.id)
      )
        continue;
      const names = [approval.fromMemberId, approval.toMemberId].map((id) =>
        escape(memberName(id)),
      );
      rows.push(
        `<div class="payment-record"><strong>${names.join(' ↔ ')}</strong> ${button(withdraw, approval.id, '撤回我的确认', escape)}</div>`,
      );
    }
  for (const { command, subject } of pendingNetSettlements(store, ledger.id))
    rows.push(button(command, subject, '核实上次操作', escape));
  return rows.length
    ? `<section class="panel net-offers"><h2>${t('双向净额结算')}</h2>${rows.join('')}</section>`
    : '';
}

export function netJournalMarkup(p, snapshot, uid, { memberName, money, escape }) {
  const approval = snapshot.ledger.netApprovals?.find(
    (a) => a.action === 'reverse' && a.batchId === p.id,
  );
  const actionable =
    p.type === 'payment' &&
    !p.reversedBy &&
    canConfirm(snapshot, uid, p.fromMemberId, p.toMemberId, p.amountCents);
  return `<div class="payment-record"><strong>${t(p.type === 'reversal' ? '已撤销双向净额结算' : '双向净额结算')}</strong>
    <p>${escape(memberName(p.fromMemberId))} ${p.amountCents ? '→' : '↔'} ${escape(memberName(p.toMemberId))} · ${escape(p.date)}</p>
    <p>${t('双方各抵扣 {offset}，实际转账 {cash}。', { offset: money(p.offsetCents), cash: money(p.amountCents) })}</p>
    <details><summary>${t('查看明细')}</summary>${p.entries.map((row) => `<p><button class="text-link" data-expense="${escape(row.expenseId)}">${escape(snapshot.expenses.find((e) => e.id === row.expenseId)?.title || t('账单'))}</button> · ${escape(memberName(row.fromMemberId))} → ${escape(memberName(row.toMemberId))} · ${t('抵扣 {offset}，实际转账 {cash}', { offset: money(row.amountCents - row.cashCents), cash: money(row.cashCents) })}</p>`).join('')}</details>
    ${p.reversedBy ? t('已撤销') : actionable ? approvalAction(reverse, p.id, '撤销整笔净额结算', approval, snapshot, uid, escape) : ''}</div>`;
}

export function paymentReversalMarkup(payment, expenses, { memberName, money, escape }) {
  const name = (id) => escape(memberName(id));
  const { fromMemberId, toMemberId, date, amountCents, offsetCents } = payment;
  const amount = payment.netSettlement
    ? t('双方各抵扣 {offset}，实际转账 {cash}。', {
        offset: money(offsetCents),
        cash: money(amountCents),
      })
    : money(amountCents);
  const header = `<strong>${name(fromMemberId)} ${amountCents ? '→' : '↔'} ${name(toMemberId)}</strong> · ${escape(date)} · ${amount}`;
  // A lost response may have already resulted in a reversal in the current snapshot.
  if (payment.reversedBy) return `${header}<br>${t('已撤销双向净额结算')}`;
  const changes = reversalChanges(expenses, payment).map(({ from, to, before, after }) =>
    t('撤销后，{from} → {to} 的待收金额由 {before} 变为 {after}。', {
      from: name(from),
      to: name(to),
      before: money(before),
      after: money(after),
    }),
  );
  return `${header}<br>${changes.join('<br>') || t('撤销后，双方的待收金额不变。')}`;
}

export function openNetSettlement(
  command,
  subject,
  { state, openDialog, submitForm, finishSave, errorSlot, money, memberName, escape },
) {
  const { snapshot, store } = state;
  const ledgerId = snapshot.ledger.id;
  const attempt = paymentSubmission(store, ledgerId, undefined, subject, command);
  let payload = attempt.pending?.payload,
    description = '',
    label;
  if (command === record) {
    const [a, b] = JSON.parse(subject);
    payload ??= netSettlementPlan(snapshot.expenses, a, b);
    if (!payload) return;
    label = payload.cashCents ? '确认实际转账已收到' : '确认互抵';
    description = `<p>${escape(memberName(payload.fromMemberId))} ${payload.cashCents ? '→' : '↔'} ${escape(memberName(payload.toMemberId))}</p>
      <p>${t('双方各抵扣 {offset}，实际转账 {cash}。', { offset: money(payload.offsetCents), cash: money(payload.cashCents) })}</p>
      ${payload.allocations.map((row) => `<div class="settlement-line"><span>${escape(snapshot.expenses.find((e) => e.id === row.expenseId)?.title || t('账单'))} · ${escape(memberName(row.fromMemberId))} → ${escape(memberName(row.toMemberId))}</span><strong>${t('抵扣 {offset}，实际转账 {cash}', { offset: money(row.amountCents - row.cashCents), cash: money(row.cashCents) })}</strong></div>`).join('')}`;
    if (confirmsForPayee(snapshot, store.currentUser.uid, payload.toMemberId, payload.cashCents)) {
      label = '代确认收款并结清';
      description += `<p class="form-hint">${t(
        '请先与 {name} 核实已收到 {cash}。代为确认后，双方欠款将一并结清。',
        {
          name: escape(memberName(payload.toMemberId)),
          cash: money(payload.cashCents),
        },
      )}</p>`;
    }
  } else if (command === reverse) {
    const batch = paymentGroups(snapshot.payments).find((p) => p.id === subject);
    payload ??= { batchId: subject };
    label = '撤销整笔净额结算';
    if (batch)
      description = `<p>${paymentReversalMarkup(batch, snapshot.expenses, { memberName, money, escape })}</p>`;
  } else if (command === withdraw) {
    payload ??= { approvalId: subject };
    label = '撤回我的确认';
    description = `<p>${t('仅撤回这次待处理的确认。')}</p>`;
  } else return;
  const operation = openDialog(
    t('双向净额结算'),
    `${description}<form id="net-settlement-form">${errorSlot()}<div class="form-actions"><button type="submit" class="button primary">${t(attempt.pending ? '核实上次操作' : label)}</button></div></form>`,
    '',
    false,
    { endOnLeave: true },
  );
  const isCurrent = () =>
    operation.isCurrent() && state.store === store && state.snapshot?.ledger.id === ledgerId;
  operation.element.querySelector('#net-settlement-form').addEventListener('submit', (event) => {
    if (!operation.canSubmit(event.target)) {
      event.preventDefault();
      return;
    }
    return submitForm(
      event,
      async () => {
        const result = await attempt.submit(payload);
        const message =
          result?.status === 'pending'
            ? '已提交确认，等待另一方。'
            : command === record
              ? '双方欠款已结清。'
              : command === reverse
                ? '双方欠款已恢复。'
                : '已撤回确认。';
        await finishSave(t(message), ledgerId, isCurrent);
      },
      isCurrent,
    );
  });
}
