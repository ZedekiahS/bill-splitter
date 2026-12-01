import { registerMessages, t } from './i18n.mjs';
import { assertCents } from './ledger-core.mjs';

// The exact search considers 2^n subsets. Larger ledgers get a bounded plan.
const exactMemberLimit = 14;
const centLimit = BigInt(Number.MAX_SAFE_INTEGER);

function netMembers(groups) {
  const balances = new Map();
  for (const { fromMemberId, toMemberId, totalCents } of groups) {
    const cents = BigInt(assertCents(totalCents, true));
    balances.set(fromMemberId, (balances.get(fromMemberId) ?? 0n) - cents);
    balances.set(toMemberId, (balances.get(toMemberId) ?? 0n) + cents);
  }
  return [...balances]
    .filter(([, balance]) => balance !== 0n)
    .map(([id, balance]) => ({ id, balance }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function settleMembers(members) {
  const payers = [],
    recipients = [];
  for (const { id, balance } of members) {
    if (balance < 0n) payers.push({ id, remaining: -balance });
    else recipients.push({ id, remaining: balance });
  }
  // Array.sort is stable, so ties keep the deterministic partition order.
  const largestFirst = (a, b) =>
    a.remaining > b.remaining ? -1 : a.remaining < b.remaining ? 1 : 0;
  payers.sort(largestFirst);
  recipients.sort(largestFirst);
  const transfers = [];
  let i = 0,
    j = 0;
  while (i < payers.length) {
    const payer = payers[i],
      recipient = recipients[j];
    const cents = payer.remaining < recipient.remaining ? payer.remaining : recipient.remaining;
    transfers.push({ fromMemberId: payer.id, toMemberId: recipient.id, cents });
    payer.remaining -= cents;
    recipient.remaining -= cents;
    if (payer.remaining === 0n) i++;
    if (recipient.remaining === 0n) j++;
  }
  return transfers;
}

function exactPartition(members) {
  // A connected set of k members requires at least k-1 transfers. Maximize
  // the number of independent zero-sum sets by ordering the members so that
  // as many prefixes as possible total zero. Each such prefix ends a set.
  const size = 1 << members.length;
  const totals = [0n],
    completed = new Uint8Array(size),
    last = new Uint8Array(size);
  for (let mask = 1; mask < size; mask++) {
    const first = mask & -mask;
    totals[mask] = totals[mask ^ first] + members[31 - Math.clz32(first)].balance;
    let best = -1;
    for (let bits = mask; bits; bits &= bits - 1) {
      const bit = bits & -bits;
      const previous = completed[mask ^ bit];
      if (previous > best) {
        best = previous;
        last[mask] = 31 - Math.clz32(bit);
      }
    }
    completed[mask] = best + Number(totals[mask] === 0n);
  }
  const sets = [];
  let group = [];
  for (let mask = size - 1; mask;) {
    const index = last[mask];
    group.push(members[index]);
    mask ^= 1 << index;
    if (totals[mask] === 0n) {
      sets.push(group);
      group = [];
    }
  }
  return sets;
}

export function suggestedTransfers(groups) {
  const members = netMembers(groups);
  const payers = members.filter((member) => member.balance < 0n).length;
  const lowerBound = Math.max(payers, members.length - payers);
  let plan = settleMembers(members);
  let minimumProven = plan.length === lowerBound;
  if (!minimumProven && members.length <= exactMemberLimit) {
    plan = exactPartition(members).flatMap(settleMembers);
    minimumProven = true;
  }
  const transfers = [];
  for (const { fromMemberId, toMemberId, cents } of plan) {
    // Multiple individually valid bills can total more than one transferable amount.
    let remaining = cents;
    while (remaining > centLimit) {
      transfers.push({ fromMemberId, toMemberId, amountCents: Number.MAX_SAFE_INTEGER });
      remaining -= centLimit;
    }
    transfers.push({ fromMemberId, toMemberId, amountCents: Number(remaining) });
  }
  if (transfers.length !== plan.length) {
    let outgoing = 0n,
      incoming = 0n;
    for (const { balance } of members) {
      if (balance < 0n) outgoing += (-balance + centLimit - 1n) / centLimit;
      else incoming += (balance + centLimit - 1n) / centLimit;
    }
    minimumProven = BigInt(transfers.length) === (outgoing > incoming ? outgoing : incoming);
  }
  return { transfers, minimumProven };
}

registerMessages({
  建议转账: 'Suggested transfers',
  '按所有成员的净额计算，仅用于核对，不会登记还款。':
    'Based on all members’ net balances. This preview does not record repayments.',
  无法按此金额登记: 'Cannot record this transfer in full',
  '标出的转账超出这两人之间的直接欠款。需要在账本里结清时，请按下方“待结清”的对象和金额转账。':
    'The marked transfers exceed the direct debt between those members. To settle the bills in the ledger, follow the names and amounts under Outstanding below.',
  '所有成员的净额均为零。': 'All members have a zero net balance.',
  '最少 {count} 笔转账': ({ count }) =>
    count === 1 ? 'Minimum: 1 transfer' : 'Minimum: {count} transfers',
  '建议 {count} 笔转账，可能还有更少笔数的方案。':
    'Suggested plan: {count} transfers. A shorter plan may exist.',
});

export function suggestedTransfersMarkup(groups, { memberName, money, escape }) {
  if (!groups.length) return '';
  const { transfers, minimumProven } = suggestedTransfers(groups);
  const count = transfers.length;
  const summary = count
    ? t(minimumProven ? '最少 {count} 笔转账' : '建议 {count} 笔转账，可能还有更少笔数的方案。', {
        count,
      })
    : t('所有成员的净额均为零。');
  const remaining = new Map(
    groups.map((g) => [JSON.stringify([g.fromMemberId, g.toMemberId]), g.totalCents]),
  );
  let needsDirectPayments = false;
  const rows = transfers.map(({ fromMemberId, toMemberId, amountCents }) => {
    const key = JSON.stringify([fromMemberId, toMemberId]);
    const available = remaining.get(key) ?? 0;
    const recordable = amountCents <= available;
    if (recordable) remaining.set(key, available - amountCents);
    else needsDirectPayments = true;
    const warning = recordable ? '' : ` · <strong>${t('无法按此金额登记')}</strong>`;
    return `<li>${escape(memberName(fromMemberId))} → ${escape(memberName(toMemberId))} · ${escape(money(amountCents))}${warning}</li>`;
  });
  const guidance = needsDirectPayments
    ? t(
        '标出的转账超出这两人之间的直接欠款。需要在账本里结清时，请按下方“待结清”的对象和金额转账。',
      )
    : t('按所有成员的净额计算，仅用于核对，不会登记还款。');
  return `<section class="panel"><h2>${t('建议转账')}</h2><p>${summary}</p>${rows.length ? `<ul>${rows.join('')}</ul>` : ''}<p class="muted">${guidance}</p></section>`;
}
