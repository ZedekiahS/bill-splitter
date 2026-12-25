import { fail } from './domain-error.mjs';
import { settlementGroups } from './settlement-plans.mjs';
import { ensureHistory } from './expense-history.mjs';

export function transferOwnership(state, ledgerId, user, memberId) {
  const ledger = state.ledgers[ledgerId];
  const target = state.members[ledgerId][memberId];
  if (
    !target?.uid ||
    target.uid === user.uid ||
    target.status === 'inactive' ||
    !ledger.memberUids.includes(target.uid)
  ) {
    throw fail('请选择已加入且仍在使用账本的其他成员。');
  }
  ledger.ownerUid = target.uid;
  for (const invite of Object.values(state.invites)) {
    if (invite.ledgerId === ledgerId) invite.ownerUid = target.uid;
  }
}

// Renames the caller's own member row. Expense history keeps the name used at the time.
export function renameOwnMember(state, ledgerId, user, name, at) {
  if (state.ledgers[ledgerId].status === 'archived') return false;
  const member = Object.values(state.members[ledgerId]).find((m) => m.uid === user.uid);
  if (!member || member.name === name) return false;
  for (const expenseId of Object.keys(state.expenses[ledgerId] || {}))
    ensureHistory(state, ledgerId, expenseId);
  (member.nameHistory ||= []).push({ before: member.name, after: name, at, actorUid: user.uid });
  member.name = name;
  return true;
}

export function departureTemplates(templates, memberId) {
  return templates
    .filter(
      (t) =>
        t.status === 'active' &&
        (t.payerMemberId === memberId || Object.hasOwn(t.shares, memberId)),
    )
    .map(({ id, title, updatedAt }) => ({ id, title, updatedAt: updatedAt ?? null }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function leaveLedger(state, ledgerId, user, at, reviewedTemplates = []) {
  const ledger = state.ledgers[ledgerId];
  if (ledger.ownerUid === user.uid) throw fail('请先移交账本管理员，再退出账本。');
  const pair = Object.entries(state.members[ledgerId]).find(
    ([, member]) => member.uid === user.uid,
  );
  if (!pair) throw fail('你还不是该账本成员。认领申请须由管理员批准。', 403);
  const [memberId, member] = pair;
  const templates = state.templates[ledgerId] || {};
  const paused = departureTemplates(
    Object.entries(templates).map(([id, t]) => ({ ...t, id })),
    memberId,
  );
  if (
    !Array.isArray(reviewedTemplates) ||
    reviewedTemplates.length !== paused.length ||
    paused.some(
      (t, i) =>
        t.id !== reviewedTemplates[i]?.id ||
        t.title !== reviewedTemplates[i]?.title ||
        t.updatedAt !== reviewedTemplates[i]?.updatedAt,
    )
  ) {
    throw fail('待暂停的周期模板已变化，请核对清单后再次确认退出。', 409);
  }
  for (const { id } of paused) {
    templates[id].status = 'paused';
    templates[id].updatedAt = at;
  }
  const expenseIds = Object.entries(state.expenses[ledgerId] || {})
    .filter(
      ([, expense]) =>
        expense.payerMemberId === memberId || Object.hasOwn(expense.shares, memberId),
    )
    .map(([id]) => id);
  const departures = ((state.departures ||= {})[ledgerId] ||= {});
  departures[memberId] = { uid: user.uid, at, title: ledger.title, expenseIds };
  // Resolve legacy history actor names before releasing the account binding.
  for (const id of Object.keys(state.expenses[ledgerId] || {})) ensureHistory(state, ledgerId, id);
  ledger.memberUids = ledger.memberUids.filter((uid) => uid !== user.uid);
  if (ledger.netApprovals) {
    ledger.netApprovals = ledger.netApprovals.filter(
      (approval) => approval.fromMemberId !== memberId && approval.toMemberId !== memberId,
    );
  }
  for (const [token, invite] of Object.entries(state.invites)) {
    if (invite.ledgerId !== ledgerId) continue;
    if (invite.memberId === memberId && invite.status === 'accepted') invite.status = 'revoked';
    const claim = state.claims[token]?.[user.uid];
    if (claim?.status === 'pending') claim.status = 'rejected';
  }
  member.uid = null;
  member.status = 'inactive';
  member.departedAt = at;
  (member.statusHistory ||= []).push({ status: 'inactive', at, actorUid: user.uid });
  return memberId;
}

export function departedStatements(state, ledgerId, uid) {
  const statements = [];
  for (const [memberId, saved] of Object.entries(state.departures?.[ledgerId] || {})) {
    if (saved.uid !== uid) continue;
    const expenses = saved.expenseIds.map((id) => ({ ...state.expenses[ledgerId][id], id }));
    const statement = {
      title: saved.title,
      leftAt: saved.at,
      currency: state.ledgers[ledgerId].currency,
      pay: [],
      receive: [],
    };
    for (const group of settlementGroups(expenses)) {
      const paying = group.fromMemberId === memberId;
      if (!paying && group.toMemberId !== memberId) continue;
      const other = state.members[ledgerId][paying ? group.toMemberId : group.fromMemberId];
      statement[paying ? 'pay' : 'receive'].push({
        name: other.name,
        amountCents: group.totalCents,
      });
    }
    statements.push(statement);
  }
  return statements;
}
