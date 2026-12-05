// Joint payers: one bill paid by several people (for example each card paid
// half). It is stored as linked per-payer parts, each an ordinary expense, so
// balances, repayments, exports and net settlement need no special cases.
// Part j has the amount payer j paid, and each participant's share is spread
// across the parts in proportion to what each payer paid, to the cent: every
// part adds up to its payer's amount and every participant's parts add up to
// their share.
import { fail } from './domain-error.mjs';

export function normalizePayers(payers, amountCents, members) {
  const entries = Object.entries(payers || {});
  if (entries.length < 2 || entries.length > 10) throw fail('共同付款请选择 2–10 位付款人。');
  let total = 0;
  for (const [id, cents] of entries) {
    if (!Object.hasOwn(members, id)) throw fail('请选择账本中的付款人。');
    if (!Number.isSafeInteger(cents) || cents <= 0) throw fail('每位付款人的金额都要大于 0。');
    total += cents;
  }
  if (total !== amountCents) throw fail('各付款人的金额合计需要等于账单总额。');
  return entries;
}

// payers: [[memberId, cents], ...]; shares: { memberId: cents } summing to the total.
export function splitJoint(payers, shares) {
  const remaining = new Map(Object.entries(shares));
  return payers.map(([payerMemberId, paid], index) => {
    const last = index === payers.length - 1;
    const left = [...remaining.values()].reduce((sum, cents) => sum + cents, 0);
    const part = {};
    if (last) for (const [id, cents] of remaining) part[id] = cents;
    else {
      // Largest remainder: floor of the proportional amount, then one cent
      // each to the largest fractions until the part equals what was paid.
      const rows = [...remaining].map(([id, cents]) => {
        const exact = (paid * cents) / left;
        return { id, cents: Math.floor(exact), fraction: exact - Math.floor(exact), cap: cents };
      });
      let missing = paid - rows.reduce((sum, row) => sum + row.cents, 0);
      for (const row of [...rows].sort(
        (a, b) => b.fraction - a.fraction || a.id.localeCompare(b.id),
      )) {
        if (!missing) break;
        if (row.cents < row.cap) {
          row.cents++;
          missing--;
        }
      }
      for (const row of rows) part[row.id] = row.cents;
    }
    for (const [id, cents] of Object.entries(part)) remaining.set(id, remaining.get(id) - cents);
    return {
      payerMemberId,
      amountCents: paid,
      shares: Object.fromEntries(Object.entries(part).filter(([, cents]) => cents > 0)),
    };
  });
}

// The parts of one joint bill, in payer order.
export function jointParts(expenses, jointId) {
  return expenses
    .filter((e) => e.joint?.id === jointId)
    .sort((a, b) => a.joint.index - b.joint.index);
}
