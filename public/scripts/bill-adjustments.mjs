import { weightedDifference } from './money-allocation.mjs';
import { fail } from './domain-error.mjs';

export const adjustmentKinds = {
  discount: '整单优惠',
  delivery: '配送费',
  service: '服务费',
  tax: '税费',
  tip: '小费',
  other: '其他附加费',
};

// The original item subtotals are always the basis. Allocate the final change
// back to each member's items so refunds and category reports use actual costs.
export function applyBillAdjustments(pieces, adjustments, equalDiners) {
  if (!Array.isArray(adjustments) || adjustments.length > Object.keys(adjustmentKinds).length)
    throw fail('整单调整无效。');
  const base = new Map();
  for (const piece of pieces)
    for (const [id, cents] of Object.entries(piece.shares))
      base.set(id, (base.get(id) || 0) + cents);
  const members = equalDiners ?? [...base.keys()],
    amounts = members.map((id) => base.get(id));
  const changes = members.map(() => 0n),
    seen = new Set();
  for (const row of adjustments) {
    if (
      !row ||
      !Object.hasOwn(adjustmentKinds, row.kind) ||
      seen.has(row.kind) ||
      !['equal', 'proportional'].includes(row.mode) ||
      !Number.isSafeInteger(row.amountCents) ||
      row.amountCents <= 0
    )
      throw fail('整单调整无效。');
    seen.add(row.kind);
    const sign = row.kind === 'discount' ? -1 : 1;
    const allocated = weightedDifference(
      sign * row.amountCents,
      row.mode === 'equal' ? members.map(() => 1) : amounts,
    );
    for (const [i, cents] of allocated.entries()) {
      if (cents < -amounts[i]) throw fail('优惠超过成员的消费金额，请核对分配方式。');
      changes[i] += BigInt(cents);
    }
  }
  // If every item is shared by the same diners, equal and proportional fees
  // both apply to equal unrounded shares. Round the final total only once.
  if (equalDiners) {
    const total = amounts.reduce((n, amount, i) => n + BigInt(amount) + changes[i], 0n);
    const count = BigInt(members.length);
    for (const [i, amount] of amounts.entries())
      changes[i] = total / count + (BigInt(i) < total % count ? 1n : 0n) - BigInt(amount);
  }
  let total = 0n;
  for (const [i, id] of members.entries()) {
    total += BigInt(amounts[i]) + changes[i];
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('账本合计超出支持范围。');
    if (!changes[i]) continue;
    const weights = pieces.map((p) =>
      amounts[i] ? p.shares[id] || 0 : Number(Object.hasOwn(p.shares, id)),
    );
    const parts = weightedDifference(Number(changes[i]), weights);
    pieces.forEach((p, j) => {
      if (parts[j]) p.shares[id] += parts[j];
    });
  }
}
