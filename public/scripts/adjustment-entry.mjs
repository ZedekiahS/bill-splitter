import { adjustmentKinds } from './bill-adjustments.mjs';
import { parseMoney } from './ledger-core.mjs';
import { weightedDifference } from './money-allocation.mjs';
import { t } from './i18n.mjs';

export function adjustmentDraft(rows = []) {
  return Object.fromEntries(
    rows.map((row) => [
      row.kind,
      {
        amount:
          String(Math.floor(row.amountCents / 100)) +
          '.' +
          String(row.amountCents % 100).padStart(2, '0'),
        mode: row.mode,
      },
    ]),
  );
}
export function parsedAdjustments(draft = {}) {
  return Object.entries(draft)
    .filter(([, row]) => row.amount.trim())
    .map(([kind, row]) => ({
      kind,
      amountCents: parseMoney(row.amount, { allowZero: true }),
      mode: row.mode,
    }))
    .filter((row) => row.amountCents);
}
export function splitTermsMarkup(expense, { money, memberName, escape }) {
  const entries = [];
  if (expense.shareUnits?.length)
    entries.push(
      `${t('份数')} · ${expense.shareUnits.map((r) => `${escape(memberName(r.memberId))} × ${r.units}`).join('、')}`,
    );
  for (const row of expense.adjustments || [])
    entries.push(
      `${t(adjustmentKinds[row.kind])} · ${money(row.kind === 'discount' ? -row.amountCents : row.amountCents)} · ${t(row.mode === 'equal' ? '参与人均摊' : '按菜品金额')}`,
    );
  return entries.map((line) => `<p class="form-hint">${line}</p>`).join('');
}
export function mountAdjustments(panel, { initial, recovered, currency, locked }) {
  const details = document.createElement('details');
  details.className = 'entry-extras';
  details.innerHTML = `<summary>${t('整单优惠与附加费')}</summary>`;
  const draft = recovered?.adjustmentFields || adjustmentDraft(initial.adjustments);
  for (const [kind, label] of Object.entries(adjustmentKinds)) {
    const row = document.createElement('div');
    row.className = 'form-grid';
    row.innerHTML = `<label class="form-field"><span>${t(label)} · ${currency}</span><input class="form-input" data-adjustment="${kind}" inputmode="decimal" placeholder="0.00"></label><label class="form-field"><span>${t('分配方式')}</span><select class="form-select" data-adjustment-mode="${kind}"><option value="proportional">${t('按菜品金额')}</option><option value="equal">${t('参与人均摊')}</option></select></label>`;
    const input = row.querySelector('input'),
      mode = row.querySelector('select');
    input.value = draft[kind]?.amount || '';
    mode.value = draft[kind]?.mode || (kind === 'delivery' ? 'equal' : 'proportional');
    input.disabled = mode.disabled = locked;
    details.append(row);
  }
  const read = () =>
    Object.fromEntries(
      Object.keys(adjustmentKinds).map((kind) => [
        kind,
        {
          amount: details.querySelector(`[data-adjustment="${kind}"]`).value,
          mode: details.querySelector(`[data-adjustment-mode="${kind}"]`).value,
        },
      ]),
    );
  details.open = Boolean(initial.receiptCurrency || Object.values(draft).some((row) => row.amount));
  panel.append(details);
  return read;
}

// Convert all receipt components together, keeping the final charged total exact.
export function convertReceiptItems(items, adjustments, fx, booked) {
  const discount = adjustments.find((row) => row.kind === 'discount');
  const extras = adjustments.filter((row) => row.kind !== 'discount');
  const original = fx.originalAmountCents;
  const discountCents = discount
    ? Number(
        (BigInt(discount.amountCents) * BigInt(booked) + BigInt(original) / 2n) / BigInt(original),
      )
    : 0;
  if (!Number.isSafeInteger(booked + discountCents)) throw new Error('账单合计超出支持范围。');
  const amounts = weightedDifference(
    booked + discountCents,
    [...items, ...extras].map((row) => row.amountCents),
  );
  if (items.some((_, i) => !amounts[i])) throw new Error('部分条目折算不足一分，请先合并条目。');
  return {
    items: items.map((row, i) => ({ ...row, amountCents: amounts[i] })),
    adjustments: [
      ...(discountCents ? [{ ...discount, amountCents: discountCents }] : []),
      ...extras
        .map((row, i) => ({ ...row, amountCents: amounts[items.length + i] }))
        .filter((row) => row.amountCents),
    ],
  };
}
