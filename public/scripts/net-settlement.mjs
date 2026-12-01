import { settlementGroups } from './settlement-plans.mjs';

export function canApproveNetSettlement(ownerUid, uid, from, to, cashCents) {
  if (uid === ownerUid) return true;
  if (cashCents > 0) return uid === to.uid;
  return !from.departedAt && !to.departedAt && (uid === from.uid || uid === to.uid);
}

// Both directions settle in full. Offset the oldest debts first; explicitly
// assign the remaining real transfer to the larger direction's later bills.
export function netSettlementPlan(expenses, memberA, memberB) {
  if (!memberA || !memberB || memberA === memberB) return null;
  const groups = settlementGroups(expenses).filter(
    (g) =>
      (g.fromMemberId === memberA && g.toMemberId === memberB) ||
      (g.fromMemberId === memberB && g.toMemberId === memberA),
  );
  if (groups.length !== 2) return null;
  groups.sort((a, b) => b.totalCents - a.totalCents || (a.fromMemberId < b.fromMemberId ? -1 : 1));
  const [forward, back] = groups,
    offsetCents = back.totalCents;
  const allocations = groups.flatMap((group) => {
    let remainingOffset = offsetCents;
    return group.expenses.map((expense) => {
      const amountCents = expense.remainingCents,
        offset = Math.min(remainingOffset, amountCents);
      remainingOffset -= offset;
      return {
        expenseId: expense.id,
        fromMemberId: group.fromMemberId,
        toMemberId: group.toMemberId,
        expectedVersion: expense.version || 1,
        amountCents,
        cashCents: amountCents - offset,
      };
    });
  });
  return {
    fromMemberId: forward.fromMemberId,
    toMemberId: forward.toMemberId,
    cashCents: forward.totalCents - offsetCents,
    offsetCents,
    allocations,
  };
}

export function matchesNetPlan(expected, received) {
  if (!expected || !received || !Array.isArray(received.allocations)) return false;
  const header = ['fromMemberId', 'toMemberId', 'cashCents', 'offsetCents'];
  const fields = [
    'expenseId',
    'fromMemberId',
    'toMemberId',
    'expectedVersion',
    'amountCents',
    'cashCents',
  ];
  return (
    header.every((key) => received[key] === expected[key]) &&
    received.allocations.length === expected.allocations.length &&
    expected.allocations.every((row, i) =>
      fields.every((key) => row[key] === received.allocations[i]?.[key]),
    )
  );
}
