// Largest remainders in input order keep rounding stable across backup restores.
export function weightedDifference(difference, weights) {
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
