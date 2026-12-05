import { fail } from './domain-error.mjs';
import { assertCents, validateDate } from './ledger-core.mjs';
import { categories, checkedSum, consumptionRows } from './expense-analytics.mjs';
import { randomId as newId } from './random-id.mjs';

// A family ledger tracks what a household earns and spends against monthly
// category budgets. Spending is never split, so nobody owes anybody.
export const incomeCategories = {
  salary: '工资',
  bonus: '奖金',
  investment: '理财收益',
  side: '副业',
  gift: '红包礼金',
  other: '其他收入',
};
export const familyLimits = { incomes: 5000, note: 300 };
export const isFamily = (ledger) => ledger?.projectType === 'family';

// Family expenses carry only the payer's own share.
export function requireUnsplit(ledger, data) {
  if (!isFamily(ledger)) return;
  const payer = data.payerMemberId;
  if (
    Object.entries(data.shares || {}).some(([id, cents]) => id !== payer && cents) ||
    (data.items || []).some((item) => item.memberIds.some((id) => id !== payer))
  )
    throw fail('家庭账本的支出不分摊，只记录付款人。');
}
export function requireNoSplits(state, id) {
  const split = Object.values(state.expenses[id] || {}).some(
    (e) =>
      e.status === 'active' &&
      (Object.entries(e.shares || {}).some(([m, cents]) => m !== e.payerMemberId && cents) ||
        (e.items || []).some((item) => item.memberIds.some((m) => m !== e.payerMemberId))),
  );
  if (split) throw fail('这个账本已有分摊记录，不能改成家庭记账。可以新建一个家庭账本。');
}

export function incomeData(payload, members) {
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  if (!title || title.length > 60) throw fail('收入名称不能为空，且不能超过 60 个字。');
  const memberId = payload.memberId;
  if (!members[memberId]) throw fail('请选择收入归属的成员。');
  const category = payload.category || 'other';
  if (!Object.hasOwn(incomeCategories, category)) throw fail('请选择有效的收入类别。');
  const note = typeof payload.note === 'string' ? payload.note.trim() : '';
  if (note.length > familyLimits.note) throw fail('备注不能超过 300 个字。');
  return {
    title,
    amountCents: assertCents(payload.amountCents),
    date: validateDate(payload.date),
    memberId,
    category,
    note,
  };
}
export function budgetData(budgets) {
  if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets))
    throw fail('预算格式无效。');
  const result = {};
  for (const [category, cents] of Object.entries(budgets)) {
    if (!Object.hasOwn(categories, category)) throw fail('请选择有效的消费分类。');
    if (cents === null || cents === 0) continue;
    result[category] = assertCents(cents);
  }
  return result;
}

export function addIncome(state, id, user, at, payload) {
  const ledger = state.ledgers[id];
  if (!isFamily(ledger)) throw fail('只有家庭账本可以记录收入。');
  const data = incomeData(payload, state.members[id]);
  if (ledger.ownerUid !== user.uid && state.members[id][data.memberId].uid !== user.uid)
    throw fail('只能记录自己的收入。', 403);
  const incomes = ((state.incomes ||= {})[id] ||= {});
  if (Object.keys(incomes).length >= familyLimits.incomes) throw fail('收入记录已达上限。');
  const incomeId = newId();
  incomes[incomeId] = { ...data, createdByUid: user.uid, createdAt: at };
  return incomeId;
}
export function removeIncome(state, id, user, incomeId) {
  const income = state.incomes?.[id]?.[incomeId];
  if (!income) throw fail('这条收入已删除或不存在。');
  const ledger = state.ledgers[id];
  if (ledger.ownerUid !== user.uid && income.createdByUid !== user.uid)
    throw fail('只有记录人或账本管理员可以删除收入。', 403);
  delete state.incomes[id][incomeId];
}
export function setFamilyBudgets(state, id, budgets) {
  const ledger = state.ledgers[id];
  if (!isFamily(ledger)) throw fail('只有家庭账本可以设置分类预算。');
  ledger.familyBudgets = budgetData(budgets);
  return ledger.familyBudgets;
}

const sum = (rows, key = 'amountCents') => checkedSum(rows.map((r) => r[key]));

export function familyMonth(snapshot, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw fail('月份无效。');
  const spending = consumptionRows(snapshot).filter((r) => r.date.startsWith(month)),
    incomes = (snapshot.incomes || [])
      .filter((r) => r.date.startsWith(month))
      .sort((a, b) => b.date.localeCompare(a.date)),
    budgets = snapshot.ledger.familyBudgets || {},
    payers = new Map(snapshot.expenses.map((e) => [e.id, e.payerMemberId]));
  const byCategory = new Map();
  for (const row of spending)
    byCategory.set(row.category, checkedSum([byCategory.get(row.category) || 0, row.amountCents]));
  const ids = new Set([...byCategory.keys(), ...Object.keys(budgets)]);
  const spendCents = sum(spending),
    incomeCents = sum(incomes);
  return {
    month,
    incomeCents,
    spendCents,
    netCents: incomeCents - spendCents,
    budgetCents: checkedSum(Object.values(budgets)),
    categories: [...ids]
      .map((id) => ({
        id,
        label: categories[id] || categories.other,
        spentCents: byCategory.get(id) || 0,
        budgetCents: budgets[id] || 0,
      }))
      .sort((a, b) => b.spentCents - a.spentCents || b.budgetCents - a.budgetCents),
    members: snapshot.members
      .map((m) => ({
        memberId: m.id,
        name: m.name,
        spentCents: sum(spending.filter((r) => payers.get(r.expenseId) === m.id)),
        incomeCents: sum(incomes.filter((r) => r.memberId === m.id)),
      }))
      .filter((m) => m.spentCents || m.incomeCents),
    incomes,
  };
}
export function familyYear(snapshot, year) {
  if (!/^\d{4}$/.test(String(year))) throw fail('年份无效。');
  const months = Array.from({ length: 12 }, (_, i) => {
    const report = familyMonth(snapshot, `${year}-${String(i + 1).padStart(2, '0')}`);
    return {
      month: report.month,
      incomeCents: report.incomeCents,
      spendCents: report.spendCents,
      netCents: report.netCents,
    };
  });
  const incomeCents = sum(months, 'incomeCents'),
    spendCents = sum(months, 'spendCents');
  return {
    year: String(year),
    months,
    incomeCents,
    spendCents,
    netCents: incomeCents - spendCents,
  };
}
export const shiftMonth = (month, delta) => {
  const [y, m] = month.split('-').map(Number),
    d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
};
