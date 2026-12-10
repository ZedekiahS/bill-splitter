import { weightedDifference } from './money-allocation.mjs';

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
