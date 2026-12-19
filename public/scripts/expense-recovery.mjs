import { adjustmentDraft, parsedAdjustments } from './adjustment-entry.mjs';
import { originalShares, parseMoney, splitShares } from './ledger-core.mjs';
import { itemizedShares } from './expense-features.mjs';

const amountText = (cents) => (cents / 100).toFixed(2);
const stable = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
export function expenseForm(expense) {
  const shares = originalShares(expense);
  return {
    fields: {
      category: expense.category || 'uncategorized',
      title: expense.title,
      date: expense.date,
      note: expense.note || '',
      amount: amountText(expense.amountCents),
      payer: expense.payerMemberId,
      changeReason: '',
    },
    splitType: expense.items?.length ? 'items' : expense.shareUnits ? 'units' : 'amount',
    adjustmentFields: adjustmentDraft(expense.adjustments),
    'data-share-units': Object.fromEntries(
      (expense.shareUnits || []).map((row) => [row.memberId, String(row.units)]),
    ),
    percentEdited: [],
    amountDraftInitialized: true,
    participants: expense.shareUnits?.map((row) => row.memberId) || Object.keys(shares),
    'data-share-amount': Object.fromEntries(
      Object.entries(shares).map(([id, cents]) => [id, amountText(cents)]),
    ),
    'data-percent': {},
    items: (expense.items || []).map((row) => ({
      title: row.title,
      amount: amountText(row.amountCents),
      memberIds: [...row.memberIds],
      category: row.category || '',
    })),
    receipts: expense.receipts || [],
  };
}
function financial(form, previous) {
  const fields = form.fields;
  try {
    const adjustments = form.splitType === 'items' ? parsedAdjustments(form.adjustmentFields) : [];
    const result =
      form.splitType === 'items'
        ? itemizedShares(
            form.items.map((row) => ({
              title: row.title,
              amountCents: parseMoney(row.amount),
              memberIds: row.memberIds,
              category: row.category || undefined,
            })),
            adjustments,
            previous,
          )
        : {
            amountCents: parseMoney(fields.amount),
            shares: splitShares(parseMoney(fields.amount), form.participants, {
              type: form.splitType,
              units: form['data-share-units'],
              percentages: form['data-percent'],
              amounts: form['data-share-amount'],
            }),
            items: [],
          };
    return {
      amountCents: result.amountCents,
      payerMemberId: fields.payer,
      shares: originalShares({ ...result, payerMemberId: fields.payer }),
      items: result.items,
      ...(adjustments.length ? { adjustments } : {}),
      ...(form.splitType === 'units'
        ? {
            shareUnits: form.participants.map((memberId) => ({
              memberId,
              units: Number(form['data-share-units'][memberId]),
            })),
          }
        : {}),
    };
  } catch {
    return {
      raw: {
        amount: fields.amount,
        payer: fields.payer,
        splitType: form.splitType,
        participants: form.participants,
        items: form.items,
        units: form['data-share-units'],
        adjustmentFields: form.adjustmentFields,
        amounts: form['data-share-amount'],
        percentages: form['data-percent'],
      },
    };
  }
}
function value(form, key, previous) {
  if (key === 'financial') return financial(form, previous);
  if (key === 'receipts') return form.receipts.map((row) => row.id || row.dataUrl);
  return form.fields[key] || (key === 'category' ? 'uncategorized' : '');
}
export function reconcileExpenseDraft(record, latest) {
  const base = expenseForm(record.options.initial),
    mine = record.form,
    current = expenseForm(latest);
  const locked =
    latest.fxPosting ||
    latest.refunds?.length ||
    Object.values(latest.returned || {}).some(Boolean) ||
    Object.values(latest.repaid || {}).some((amount) => amount > 0);
  const amountsOnly = (form) => {
    const result = financial(form, latest);
    if (result.items) result.items = result.items.map(({ category, ...item }) => item);
    return stable(result);
  };
  return ['title', 'date', 'financial', 'category', 'note', 'receipts'].map((key) => {
    const before = stable(value(base, key, record.options.initial)),
      own = stable(value(mine, key, record.options.initial)),
      remote = stable(value(current, key, latest));
    const changed = own !== before,
      remoteChanged = remote !== before,
      restricted = key === 'financial' && locked && amountsOnly(mine) !== amountsOnly(current);
    return {
      key,
      mine,
      current,
      changed,
      remoteChanged,
      restricted,
      conflict: (changed && remoteChanged && own !== remote) || restricted,
      choice: changed && !restricted ? 'mine' : 'current',
    };
  });
}
export function resolveExpenseDraft(record, latest, groups, choices = {}) {
  const form = structuredClone(record.form);
  for (const group of groups) {
    const choice = choices[group.key] || group.choice;
    if (group.restricted && choice === 'mine') throw new Error('已收款的账单不能修改金额或分摊。');
    const source = group[choice];
    if (!source) throw new Error('请选择要保留的内容。');
    if (group.key === 'financial') {
      for (const key of [
        'splitType',
        'percentEdited',
        'amountDraftInitialized',
        'participants',
        'items',
        'data-percent',
        'data-share-amount',
        'data-share-units',
        'adjustmentFields',
      ])
        form[key] = structuredClone(source[key]);
      form.fields.amount = source.fields.amount;
      form.fields.payer = source.fields.payer;
    } else if (group.key === 'receipts') form.receipts = structuredClone(source.receipts);
    else form.fields[group.key] = source.fields[group.key];
  }
  if (latest.fx) {
    // FX fixes the booked amount and purchase date throughout later corrections.
    form.fields.date = latest.date;
    form.fields.amount = amountText(latest.amountCents);
    delete form.fxDraft;
  }
  return {
    ...record,
    attempt: null,
    form,
    title: form.fields.title,
    options: { ...record.options, initial: structuredClone(latest) },
  };
}
