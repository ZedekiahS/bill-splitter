import { fail } from './domain-error.mjs';
import { applyPayment, assertCents, expenseDebts } from './ledger-core.mjs';

function sum(values) {
  const result = values.reduce((n, value) => n + BigInt(value), 0n);
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('账本合计超出支持范围。');
  return Number(result);
}
export function settlementGroups(expenses) {
  const groups = new Map();
  for (const expense of expenses) {
    if (expense.status !== 'active') continue;
    for (const { fromMemberId, toMemberId, amountCents: remainingCents } of expenseDebts(expense)) {
      const key = JSON.stringify([fromMemberId, toMemberId]);
      if (!groups.has(key)) groups.set(key, { fromMemberId, toMemberId, expenses: [] });
      groups.get(key).expenses.push({ ...expense, remainingCents });
    }
  }
  return [...groups.values()].map((group) => ({
    ...group,
    totalCents: sum(group.expenses.map((e) => e.remainingCents)),
    expenses: group.expenses.sort(
      (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    ),
  }));
}

// A later refund can turn an outstanding receipt into a debt in the other direction.
// Replay the journal entries on copies, then compare the same totals the page displays.
export function reversalChanges(expenses, { entries, fromMemberId, toMemberId }) {
  const projected = new Map(expenses.map((e) => [e.id, e]));
  for (const entry of entries) {
    const e = projected.get(entry.expenseId);
    const copy = { ...e, repaid: { ...e.repaid }, returned: { ...e.returned } };
    applyPayment(copy, entry, -1);
    projected.set(e.id, copy);
  }
  const current = settlementGroups(expenses),
    reversed = settlementGroups(projected.values());
  const total = (groups, from, to) =>
    groups.find((g) => g.fromMemberId === from && g.toMemberId === to)?.totalCents ?? 0;
  return [
    [fromMemberId, toMemberId],
    [toMemberId, fromMemberId],
  ]
    .map(([from, to]) => ({
      from,
      to,
      before: total(current, from, to),
      after: total(reversed, from, to),
    }))
    .filter(({ before, after }) => before !== after);
}

export function repaymentPlan(expenses, { fromMemberId, toMemberId, amountCents }) {
  assertCents(amountCents);
  const group = settlementGroups(expenses).find(
    (row) => row.fromMemberId === fromMemberId && row.toMemberId === toMemberId,
  );
  if (!group || amountCents > group.totalCents)
    throw fail('还款金额不能超过这两位成员的待结金额。');
  let remaining = amountCents;
  return group.expenses.flatMap((expense) => {
    if (!remaining) return [];
    const amountCents = Math.min(remaining, expense.remainingCents);
    remaining -= amountCents;
    return [
      {
        expenseId: expense.id,
        amountCents,
        expectedVersion: expense.version || 1,
        expectedRemaining: expense.remainingCents,
      },
    ];
  });
}
export function paymentGroups(payments) {
  const groups = new Map();
  for (const payment of payments) {
    const key = payment.batchId || payment.id;
    if (!groups.has(key)) groups.set(key, { ...payment, id: key, entries: [] });
    groups.get(key).entries.push(payment);
  }
  return [...groups.values()].map((row) => {
    const reversedBy = row.entries.every((p) => p.reversedBy) ? row.entries[0].reversedBy : null;
    if (!row.netSettlement)
      return { ...row, amountCents: sum(row.entries.map((p) => p.amountCents)), reversedBy };
    const from = row.netFromMemberId;
    return {
      ...row,
      fromMemberId: from,
      toMemberId: from === row.fromMemberId ? row.toMemberId : row.fromMemberId,
      amountCents: sum(row.entries.map((p) => p.cashCents)),
      offsetCents: sum(
        row.entries.filter((p) => p.fromMemberId !== from).map((p) => p.amountCents),
      ),
      reversedBy,
    };
  });
}
