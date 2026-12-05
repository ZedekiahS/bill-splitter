import { t } from './i18n.mjs';
import { parseMoney } from './ledger-core.mjs';
import { categories } from './expense-analytics.mjs';
import { familyMonth, familyYear, incomeCategories, shiftMonth } from './family-ledger.mjs';

const monthLabel = (month) => {
  const [y, m] = month.split('-');
  return t('{year}年{month}月', { year: y, month: Number(m) });
};

// Overview body for a family ledger: this month's income, spending and budgets.
export function familyOverviewMarkup(snapshot, month, { money, escape, canWrite, recentExpenses }) {
  const report = familyMonth(snapshot, month);
  const budgets = report.categories.length
    ? report.categories
        .map((c) => {
          const over = c.budgetCents && c.spentCents > c.budgetCents,
            ratio = c.budgetCents
              ? Math.min(100, Math.round((c.spentCents / c.budgetCents) * 100))
              : 0;
          return `<div class="family-budget${over ? ' is-over' : ''}"><div class="family-budget-head"><strong>${escape(t(c.label))}</strong><span>${money(c.spentCents)}${c.budgetCents ? ` / ${money(c.budgetCents)}` : ` · ${t('未设预算')}`}</span></div>${c.budgetCents ? `<div class="family-budget-track" role="progressbar" aria-label="${escape(t(c.label))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${ratio}"><span style="width:${ratio}%"></span></div>${over ? `<small>${t('超支 {amount}', { amount: money(c.spentCents - c.budgetCents) })}</small>` : ''}` : ''}</div>`;
        })
        .join('')
    : `<p class="muted">${t('这个月还没有支出。设置分类预算后，这里会显示进度。')}</p>`;
  const members = report.members.length
    ? report.members
        .map(
          (m) =>
            `<div class="activity-row"><div><strong>${escape(m.name)}</strong><small>${t('支出')} ${money(m.spentCents)} · ${t('收入')} ${money(m.incomeCents)}</small></div></div>`,
        )
        .join('')
    : `<p class="muted">${t('本月还没有记录。')}</p>`;
  const incomes = report.incomes.length
    ? report.incomes
        .map(
          (r) =>
            `<div class="activity-row"><div><strong>${escape(r.title)}</strong><small>${escape(r.date)} · ${escape(t(incomeCategories[r.category] || incomeCategories.other))} · ${escape(snapshot.members.find((m) => m.id === r.memberId)?.name || '')}</small></div><strong class="amount-in">+${money(r.amountCents)}</strong>${canWrite ? `<button class="text-link danger-link" data-remove-income="${escape(r.id)}" aria-label="${escape(t('删除收入 {title}', { title: r.title }))}">${t('删除')}</button>` : ''}</div>`,
        )
        .join('')
    : `<p class="muted">${t('本月还没有收入记录。')}</p>`;
  return `<div class="family-month" role="group" aria-label="${t('选择月份')}"><button class="button secondary small-button" data-family-month="-1" aria-label="${t('上个月')}">‹</button><strong>${escape(monthLabel(month))}</strong><button class="button secondary small-button" data-family-month="1" aria-label="${t('下个月')}">›</button><button class="text-link" data-action="family-year">${t('年度报表')}</button></div>
  <dl class="project-totals family-totals"><div><dt>${t('本月收入')}</dt><dd class="amount-in">${money(report.incomeCents)}</dd></div><div><dt>${t('本月支出')}</dt><dd>${money(report.spendCents)}</dd></div><div><dt>${t('结余')}</dt><dd class="${report.netCents < 0 ? 'amount-out' : ''}">${money(report.netCents)}</dd></div></dl>
  <div class="overview-grid"><div class="main-column"><section class="panel"><div class="section-heading"><h2>${t('分类预算')}</h2>${canWrite ? `<button class="text-link" data-action="family-budgets">${t('设置预算')}</button>` : ''}</div>${report.budgetCents ? `<p class="form-hint">${t('本月预算合计 {amount}，已用 {spent}', { amount: money(report.budgetCents), spent: money(report.spendCents) })}</p>` : ''}${budgets}</section><section class="panel"><div class="section-heading"><h2>${t('最近支出')}</h2><button class="text-link" data-view="expenses">${t('查看全部')}</button></div>${recentExpenses}</section></div>
  <aside class="side-column"><section class="panel"><div class="section-heading"><h2>${t('本月收入')}</h2>${canWrite ? `<button class="text-link" data-action="family-income">${t('记收入')}</button>` : ''}</div>${incomes}</section><section class="panel-quiet"><div class="section-heading"><h2>${t('家庭成员')}</h2></div>${members}</section></aside></div>`;
}

export function openIncomeDialog({
  state,
  openDialog,
  submitForm,
  finishSave,
  errorSlot,
  escape,
  today,
}) {
  const s = state.snapshot,
    me = s.members.find((m) => m.uid === state.store.currentUser.uid),
    owner = s.ledger.ownerUid === state.store.currentUser.uid,
    members = owner ? s.members.filter((m) => m.status !== 'departed') : me ? [me] : [];
  openDialog(
    t('记一笔收入'),
    `<form id="income-form"><label class="form-field"><span class="field-label">${t('金额 ·')} ${escape(s.ledger.currency)}</span><input class="form-input amount-input" name="amount" inputmode="decimal" placeholder="0.00" required autofocus></label><label class="form-field"><span class="field-label">${t('收入名称')}</span><input class="form-input" name="title" maxlength="60" placeholder="${t('例如：12 月工资')}" required></label><div class="form-grid"><label class="form-field"><span class="field-label">${t('类别')}</span><select class="form-select" name="category">${Object.entries(
      incomeCategories,
    )
      .map(([id, label]) => `<option value="${id}">${t(label)}</option>`)
      .join(
        '',
      )}</select></label><label class="form-field"><span class="field-label">${t('日期')}</span><input class="form-input" type="date" name="date" value="${escape(today)}" required></label></div><label class="form-field"><span class="field-label">${t('归属成员')}</span><select class="form-select" name="memberId">${members.map((m) => `<option value="${escape(m.id)}" ${m.id === me?.id ? 'selected' : ''}>${escape(m.name)}</option>`).join('')}</select></label><label class="form-field"><span class="field-label">${t('备注（选填）')}</span><input class="form-input" name="note" maxlength="300"></label>${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('保存收入')}</button></div></form>`,
  );
  const form = document.querySelector('#income-form');
  form.addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.addIncome(s.ledger.id, {
        title: data.get('title').trim(),
        amountCents: parseMoney(data.get('amount')),
        date: data.get('date'),
        category: data.get('category'),
        memberId: data.get('memberId'),
        note: data.get('note').trim(),
      });
      await finishSave(t('收入已记录。'));
    }),
  );
}

export function openBudgetDialog({ state, openDialog, submitForm, finishSave, errorSlot, escape }) {
  const s = state.snapshot,
    current = s.ledger.familyBudgets || {};
  const rows = Object.entries(categories)
    .map(
      ([id, label]) =>
        `<label class="form-field family-budget-input"><span class="field-label">${t(label)}</span><input class="form-input" name="${id}" inputmode="decimal" placeholder="${t('不设')}" value="${current[id] ? escape((current[id] / 100).toFixed(2)) : ''}"></label>`,
    )
    .join('');
  openDialog(
    t('每月分类预算'),
    `<form id="budget-form" class="family-budget-form"><p class="form-hint">${t('每个月都按这个金额计算，留空表示不设预算。')}</p><div class="form-grid">${rows}</div>${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('保存预算')}</button></div></form>`,
  );
  document.querySelector('#budget-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      const budgets = {};
      for (const id of Object.keys(categories)) {
        const value = String(data.get(id) || '').trim();
        budgets[id] = value ? parseMoney(value, { allowZero: true }) : null;
      }
      await state.store.setFamilyBudgets(s.ledger.id, budgets);
      await finishSave(t('预算已保存。'));
    }),
  );
}

export function openYearDialog({ state, openDialog, money, escape }, year) {
  const report = familyYear(state.snapshot, year),
    peak = Math.max(1, ...report.months.flatMap((m) => [m.incomeCents, m.spendCents]));
  const rows = report.months
    .map((m) => {
      const bar = (cents, cls) =>
        `<span class="family-year-bar ${cls}" style="width:${Math.round((cents / peak) * 100)}%"></span>`;
      return `<tr><th scope="row">${escape(monthLabel(m.month))}</th><td class="amount-in">${money(m.incomeCents)}</td><td>${money(m.spendCents)}</td><td class="${m.netCents < 0 ? 'amount-out' : ''}">${money(m.netCents)}</td><td class="family-year-bars" aria-hidden="true">${bar(m.incomeCents, 'income')}${bar(m.spendCents, 'spend')}</td></tr>`;
    })
    .join('');
  openDialog(
    t('{year} 年度报表', { year: report.year }),
    `<div class="family-year-nav"><button class="button secondary small-button" data-family-year="${Number(year) - 1}">‹ ${Number(year) - 1}</button><button class="button secondary small-button" data-family-year="${Number(year) + 1}">${Number(year) + 1} ›</button></div><dl class="project-totals family-totals"><div><dt>${t('全年收入')}</dt><dd class="amount-in">${money(report.incomeCents)}</dd></div><div><dt>${t('全年支出')}</dt><dd>${money(report.spendCents)}</dd></div><div><dt>${t('全年结余')}</dt><dd>${money(report.netCents)}</dd></div></dl><div class="table-scroll"><table class="family-year-table"><thead><tr><th scope="col">${t('月份')}</th><th scope="col">${t('收入')}</th><th scope="col">${t('支出')}</th><th scope="col">${t('结余')}</th><th scope="col"><span class="sr-only">${t('对比')}</span></th></tr></thead><tbody>${rows}</tbody></table></div>`,
    '',
    true,
  );
}

export { shiftMonth };
