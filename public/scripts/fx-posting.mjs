// Allocate a signed difference in integer cents. The saved member order keeps a
// tied remainder with the same person after backup import remaps member IDs.
function weightedDifference(difference, weights) {
  const amount = BigInt(Math.abs(difference));
  const total = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
  const rows = weights.map((weight, index) => {
    const product = amount * BigInt(weight);
    return { index, cents: product / total, remainder: product % total };
  });
  const leftovers = Number(amount - rows.reduce((sum, row) => sum + row.cents, 0n));
  const ranked = [...rows].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (const row of ranked.slice(0, leftovers)) row.cents++;
  return rows.map((row) => Number(difference < 0 ? -row.cents : row.cents));
}

export const grossExpenseAmount = (expense) =>
  expense.fxPosting?.amountCents ?? expense.amountCents;

export function requiresFxConfirmation(originalCents, postedCents) {
  return BigInt(Math.abs(postedCents - originalCents)) * 5n >= BigInt(originalCents);
}

export function applyPostingToPieces(pieces, expense) {
  const { amountCents, memberOrder } = expense.fxPosting;
  const difference = amountCents - expense.amountCents;
  if (!difference) return;
  const weights = memberOrder.map((id) =>
    pieces.reduce((sum, piece) => sum + (piece.shares[id] || 0), 0),
  );
  const changes = weightedDifference(difference, weights);
  memberOrder.forEach((id, index) => {
    if (!changes[index]) return;
    const amounts = weightedDifference(
      changes[index],
      pieces.map((piece) => piece.shares[id] || 0),
    );
    pieces.forEach((piece, i) => {
      if (amounts[i]) piece.shares[id] += amounts[i];
    });
  });
}
