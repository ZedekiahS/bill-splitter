import { applyPayment } from './ledger-core.mjs';
import { calendarDate } from './ledger-time.mjs';
import { appendHistory, ensureHistory } from './expense-history.mjs';
import { randomId } from './random-id.mjs';
import { canApproveNetSettlement, matchesNetPlan, netSettlementPlan } from './net-settlement.mjs';
import { paymentGroups } from './settlement-plans.mjs';

const conflict = () =>
  Object.assign(new Error('待结金额已变化，请重新核对分配后确认。'), { statusCode: 409 });
const forbidden = () =>
  Object.assign(new Error('当前账号不能确认这笔净额结算。'), { statusCode: 403 });
const rows = (table) => Object.entries(table || {}).map(([id, value]) => ({ ...value, id }));

function authorize(state, id, user, at, action, pair, details) {
  const ledger = state.ledgers[id],
    members = state.members[id];
  const { fromMemberId, toMemberId, cashCents } = pair;
  const isOwner = ledger.ownerUid === user.uid;
  const from = members[fromMemberId],
    to = members[toMemberId];
  if (!canApproveNetSettlement(ledger.ownerUid, user.uid, from, to, cashCents)) throw forbidden();
  const approvals = ledger.netApprovals || [];
  const index = approvals.findIndex(
    (p) =>
      p.action === action &&
      (action === 'reverse'
        ? p.batchId === details.batchId
        : (p.fromMemberId === fromMemberId && p.toMemberId === toMemberId) ||
          (p.fromMemberId === toMemberId && p.toMemberId === fromMemberId)),
  );
  const previous = approvals[index];
  const same =
    previous &&
    (action === 'record'
      ? matchesNetPlan(details.plan, previous.plan)
      : previous.versions === details.versions);
  const previousUid =
    same && [from.uid, to.uid].includes(previous.approvedByUid) ? previous.approvedByUid : null;
  if (isOwner || cashCents > 0 || (previousUid && previousUid !== user.uid)) {
    if (index >= 0) approvals.splice(index, 1);
    return { confirmedByUids: [...new Set([previousUid, user.uid].filter(Boolean))] };
  }
  if (same && previousUid === user.uid) return { pendingId: previous.id };
  const pending = {
    id: randomId(),
    action,
    fromMemberId,
    toMemberId,
    approvedByUid: user.uid,
    createdAt: at,
    ...details,
  };
  if (index >= 0) approvals[index] = pending;
  else approvals.push(pending);
  ledger.netApprovals = approvals;
  return { pendingId: pending.id };
}

function postEntry(state, id, user, at, data) {
  const expense = state.expenses[id][data.expenseId],
    paymentId = randomId(),
    reversing = data.type === 'reversal';
  ensureHistory(state, id, data.expenseId);
  applyPayment(expense, data, reversing ? -1 : 1);
  expense.lastPaymentId = paymentId;
  state.payments[id][paymentId] = data;
  if (reversing) state.payments[id][data.reversesId].reversedBy = paymentId;
  appendHistory(state, id, data.expenseId, user, at, {
    type: reversing ? 'payment-reversed' : 'payment',
    netSettlement: true,
    cashCents: data.cashCents,
    paymentId,
    batchId: data.batchId,
    fromMemberId: data.fromMemberId,
    toMemberId: data.toMemberId,
    amountCents: data.amountCents,
  });
}

export function recordNet(state, id, user, at, requested) {
  const plan = netSettlementPlan(
    rows(state.expenses[id]),
    requested?.fromMemberId,
    requested?.toMemberId,
  );
  if (!matchesNetPlan(plan, requested)) throw conflict();
  const { pendingId, confirmedByUids } = authorize(state, id, user, at, 'record', plan, { plan });
  if (pendingId) return { status: 'pending', id: pendingId };
  const batchId = randomId(),
    date = calendarDate(state.ledgers[id].timeZone);
  for (const { expenseId, fromMemberId, toMemberId, amountCents, cashCents } of plan.allocations) {
    postEntry(state, id, user, at, {
      expenseId,
      fromMemberId,
      toMemberId,
      amountCents,
      cashCents,
      netSettlement: true,
      netFromMemberId: plan.fromMemberId,
      confirmedByUids,
      batchId,
      date,
      note: '',
      type: 'payment',
      reversesId: null,
      reversedBy: null,
      createdByUid: user.uid,
      createdAt: at,
    });
  }
  return { status: 'completed', id: batchId };
}

export function reverseNet(state, id, user, at, payload) {
  const batchId = payload?.batchId;
  if (typeof batchId !== 'string' || !batchId) throw new Error('请选择要撤销的双向净额结算。');
  const entries = rows(state.payments[id]).filter((p) => p.batchId === batchId);
  if (
    !entries.length ||
    entries.some((p) => !p.netSettlement || p.type !== 'payment' || p.reversedBy)
  )
    throw new Error('这条还款记录不可再次撤销。');
  const [group] = paymentGroups(entries);
  const versions = JSON.stringify(
    entries
      .map((p) => [p.expenseId, state.expenses[id][p.expenseId].version || 1])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const { pendingId, confirmedByUids } = authorize(
    state,
    id,
    user,
    at,
    'reverse',
    { ...group, cashCents: group.amountCents },
    { batchId, versions },
  );
  if (pendingId) return { status: 'pending', id: pendingId };
  const reversalId = randomId(),
    date = calendarDate(state.ledgers[id].timeZone);
  for (const { id: paymentId, ...p } of entries) {
    postEntry(state, id, user, at, {
      ...p,
      confirmedByUids,
      batchId: reversalId,
      reversesBatchId: batchId,
      date,
      type: 'reversal',
      reversesId: paymentId,
      reversedBy: null,
      createdByUid: user.uid,
      createdAt: at,
    });
  }
  return { status: 'completed', id: reversalId };
}

export function withdrawNet(state, id, user, payload) {
  const ledger = state.ledgers[id],
    approvals = ledger.netApprovals || [];
  const index = approvals.findIndex((p) => p.id === payload?.approvalId);
  if (index < 0) throw conflict();
  if (approvals[index].approvedByUid !== user.uid && ledger.ownerUid !== user.uid)
    throw forbidden();
  return approvals.splice(index, 1)[0].id;
}
