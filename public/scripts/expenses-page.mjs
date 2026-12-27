// Expenses page: expense rows, search and filters, recurring templates and
// saved drafts.
import { categories } from './expense-analytics.mjs';
import { t, getLanguage } from './i18n.mjs';
import { consumptionShares, expenseDebts, netExpenseAmount } from './ledger-core.mjs';
import { dueOccurrences } from './expense-features.mjs';
import { historyMarkup } from './expense-history-view.mjs';
import { commentCount } from './expense-comments.mjs';
import { filterExpenses } from './expense-search.mjs';
import { draftScope } from './expense-drafts.mjs';
import {
  $,
  escape,
  state,
  draftStore,
  icon,
  money,
  memberName,
  mine,
  owner,
  archived,
  usesSettlements,
  outstanding,
  ledgerDate,
  dateText,
  errorMessage,
  empty,
  heading,
  newExpenseButton,
  sortedExpenses,
} from './app-state.mjs';

// `settles` scans the whole ledger, so lists work it out once and pass it in.
export function statusFor(e, settles = usesSettlements()) {
  if (e.status === 'reversed') return `<span class="badge neutral">${t('已撤销')}</span>`;
  if (!settles) return '';
  if (outstanding(e) === 0) return `<span class="badge success">${t('已结清')}</span>`;
  if (expenseDebts(e).some((d) => d.fromMemberId === e.payerMemberId))
    return `<span class="badge pending">${t('退款后待结清')}</span>`;
  if (Object.values(e.repaid || {}).some((v) => v > 0))
    return `<span class="badge pending">${t('部分已还')}</span>`;
  return `<span class="badge neutral">${t('待结清')}</span>`;
}
export function expenseRows(list) {
  const family = state.snapshot.ledger.projectType === 'family',
    settles = usesSettlements();
  if (!list.length)
    return empty(
      t('这里还没有账单'),
      family
        ? t('记下家庭支出，按月查看收支。')
        : settles
          ? t('记下第一笔共同开销，分摊结果会清楚列出来。')
          : t('记下日常开销，在「我的消费」查看汇总。'),
      newExpenseButton(),
    );
  return `<div class="expense-list">${list
    .map((e) => {
      const id = mine()?.id;
      const debts = expenseDebts(e),
        incoming = debts.filter((d) => d.toMemberId === id).reduce((n, d) => n + d.amountCents, 0),
        outgoing = debts
          .filter((d) => d.fromMemberId === id)
          .reduce((n, d) => n + d.amountCents, 0);
      const relation =
        e.status === 'reversed'
          ? t('已撤销')
          : [
              incoming ? `${t('待收')} ${money(incoming)}` : '',
              outgoing ? `${t('我待付')} ${money(outgoing)}` : '',
            ]
              .filter(Boolean)
              .join(' · ') || (!settles ? '' : debts.length ? t('我无待收付') : t('已结清'));
      return `<button class="expense-row" data-expense="${escape(e.id)}"><span class="expense-icon">${icon('receipt')}</span><span class="expense-info"><span class="expense-title">${escape(e.title)} ${statusFor(e, settles)}${e.joint ? ` <span class="badge neutral">${t('共同付款 {index}/{count}', { index: e.joint.index + 1, count: e.joint.count })}</span>` : ''}${commentCount(state.snapshot, e.id) ? ` <span class="badge neutral" aria-label="${t('{count}条评论', { count: commentCount(state.snapshot, e.id) })}">💬 ${commentCount(state.snapshot, e.id)}</span>` : ''}</span><span class="expense-meta">${!settles ? t('{name}付款', { name: escape(memberName(e.payerMemberId)) }) + ` · ${escape(t(categories[e.category] || categories.uncategorized))}` : t('{name}垫付', { name: escape(memberName(e.payerMemberId)) })} · ${escape(dateText(e.date))}${settles && !family ? ` · ${t('{count}人参与', { count: Object.keys(e.shares).length })}` : ''}</span></span><span class="expense-amount"><strong>${money(netExpenseAmount(e))}</strong><small>${relation}</small></span>${icon('arrow')}</button>`;
    })
    .join('')}</div>`;
}
function filteredExpenses() {
  const id = mine()?.id;
  try {
    state.filterError = '';
    return filterExpenses(sortedExpenses(), {
      ...state.expenseFilters,
      query: state.search,
    }).filter(
      (e) =>
        state.filter === 'all' ||
        (state.filter === 'mine' && e.payerMemberId === id) ||
        (state.filter === 'participating' && Object.hasOwn(consumptionShares(e), id)),
    );
  } catch (error) {
    state.filterError = errorMessage(error);
    return [];
  }
}
const hasExpenseFilters = () =>
  Boolean(state.search.trim()) ||
  state.filter !== 'all' ||
  Boolean(state.expenseFilters.memberId || state.expenseFilters.from || state.expenseFilters.to) ||
  state.expenseFilters.status !== 'all';
function expenseFilterSummary() {
  const f = state.expenseFilters,
    parts = [];
  if (f.memberId) {
    const member = state.snapshot.members.find((m) => m.id === f.memberId);
    parts.push(
      `${member?.name || t('成员')} · ${t(f.memberRole === 'payer' ? '垫付人' : f.memberRole === 'participant' ? '参与人' : '垫付或参与')}`,
    );
  }
  if (['settled', 'reversed'].includes(f.status))
    parts.push(t(f.status === 'settled' ? '已结清' : '已撤销'));
  if (f.from) parts.push(`${t('开始日期')} ${f.from}`);
  if (f.to) parts.push(`${t('结束日期')} ${f.to}`);
  return parts.join(' · ');
}
function expenseFilterFields() {
  const f = state.expenseFilters,
    expanded = state.filtersExpanded,
    summary = expenseFilterSummary();
  return `<div id="advanced-expense-filters" class="expense-filter-fields" ${expanded ? '' : 'hidden'}><label class="form-field"><span class="field-label">${t('状态')}</span><select class="form-select" data-expense-filter="status">${[
    ['all', t('全部')],
    ...(usesSettlements()
      ? [
          ['open', t('未结清')],
          ['settled', t('已结清')],
        ]
      : []),
    ['reversed', t('已撤销')],
  ]
    .map(
      ([id, label]) =>
        `<option value="${id}" ${f.status === id ? 'selected' : ''}>${label}</option>`,
    )
    .join(
      '',
    )}</select></label><label class="form-field"><span class="field-label">${t('成员')}</span><select class="form-select" data-expense-filter="memberId"><option value="">${t('全部成员')}</option>${state.snapshot.members.map((m) => `<option value="${escape(m.id)}" ${f.memberId === m.id ? 'selected' : ''}>${escape(m.name)}</option>`).join('')}</select></label><label class="form-field"><span class="field-label">${t('成员身份')}</span><select class="form-select" data-expense-filter="memberRole" ${f.memberId ? '' : 'disabled'}>${[
    ['any', t('垫付或参与')],
    ['payer', t('垫付人')],
    ['participant', t('参与人')],
  ]
    .map(
      ([id, label]) =>
        `<option value="${id}" ${f.memberRole === id ? 'selected' : ''}>${label}</option>`,
    )
    .join(
      '',
    )}</select></label><label class="form-field"><span class="field-label">${t('开始日期')}</span><input class="form-input" type="date" data-expense-filter="from" value="${escape(f.from)}"></label><label class="form-field"><span class="field-label">${t('结束日期')}</span><input class="form-input" type="date" data-expense-filter="to" value="${escape(f.to)}"></label></div><p id="expense-filter-summary" class="form-hint" ${summary ? '' : 'hidden'}>${escape(summary)}</p><p id="expense-filter-error" class="form-error" role="alert" ${state.filterError ? '' : 'hidden'}>${escape(state.filterError)}</p>`;
}
function expenseResults(list) {
  if (!list.length && state.snapshot.expenses.length && hasExpenseFilters())
    return empty(t('没有符合条件的账单'), t('换个关键词，或清除筛选后再试。'));
  return expenseRows(list);
}
export function updateExpenseResults() {
  const list = filteredExpenses();
  const summary = $('#expense-filter-summary');
  summary.textContent = expenseFilterSummary();
  summary.hidden = !summary.textContent;
  document.querySelector('[data-expense-filter="memberRole"]').disabled =
    !state.expenseFilters.memberId;
  $('#expense-filter-error').textContent = state.filterError;
  $('#expense-filter-error').hidden = !state.filterError;
  $('#expense-result-count').textContent = t('{count}笔账单', { count: list.length });
  $('#clear-expense-filters').hidden = !hasExpenseFilters();
  $('#expense-results').innerHTML = expenseResults(list);
}
export function expensesView() {
  const filtered = filteredExpenses();
  const due = archived()
    ? []
    : dueOccurrences(
        state.snapshot.templates || [],
        state.snapshot.occurrences || [],
        ledgerDate(),
      );
  const tabs = `<div class="expense-tabs" role="group" aria-label="${t('账单内容')}">${[
    ['records', t('已记账')],
    ['saved-drafts', t('草稿')],
    ['drafts', t('待确认') + (due.length ? ` (${due.length})` : '')],
    ['templates', t('模板与周期')],
    ['history', t('操作历史')],
  ]
    .map(
      ([id, label]) =>
        `<button class="chip ${state.expenseTab === id ? 'active' : ''}" data-expense-tab="${id}" aria-pressed="${state.expenseTab === id}">${label}</button>`,
    )
    .join('')}</div>`;
  const top = heading(t('账单'), '', newExpenseButton()) + tabs;
  if (state.expenseTab === 'saved-drafts')
    return (
      top +
      `<section class="panel" id="saved-drafts"><p class="muted">${t('正在读取草稿…')}</p></section>`
    );
  if (state.expenseTab === 'templates') return top + templatesView();
  if (state.expenseTab === 'drafts') return top + draftsView(due);
  if (state.expenseTab === 'history')
    return top + `<section class="panel">${historyMarkup(state.snapshot)}</section>`;
  const family = state.snapshot.ledger.projectType === 'family',
    quickFilters = [
      ['all', t('全部')],
      ['mine', t(family ? '我付的' : '我垫付')],
      ...(family ? [] : [['participating', t('我参与')]]),
      ...(usesSettlements() ? [['open', t('未结清')]] : []),
    ];
  // With one member every quick filter would show the same bills.
  return (
    top +
    `<div class="filter-bar"><div class="filter-chips" ${usesSettlements() || family ? '' : 'hidden'}>${quickFilters
      .map(
        ([id, label]) =>
          `<button class="chip ${(id === 'open' ? state.expenseFilters.status === 'open' : state.filter === id) ? 'active' : ''}" data-filter="${id}" aria-pressed="${id === 'open' ? state.expenseFilters.status === 'open' : state.filter === id}">${label}</button>`,
      )
      .join(
        '',
      )}</div><label class="search-field">${icon('search')}<input id="expense-search" type="search" placeholder="${t('搜索账单')}" aria-label="${t('搜索账单')}" value="${escape(state.search)}" aria-controls="expense-results"></label><button type="button" class="button secondary" data-action="toggle-expense-filters" aria-controls="advanced-expense-filters" aria-expanded="${state.filtersExpanded}">${t(state.filtersExpanded ? '收起筛选' : '更多筛选')}</button></div>${expenseFilterFields()}<div class="expense-results-summary"><p id="expense-result-count" role="status" aria-live="polite">${t('{count}笔账单', { count: filtered.length })}</p><button id="clear-expense-filters" class="text-link" data-action="clear-expense-filters" ${hasExpenseFilters() ? '' : 'hidden'}>${t('清除筛选')}</button></div><section id="expense-results" class="panel">${expenseResults(filtered)}</section>`
  );
}
export const canManageTemplate = (template) =>
  !archived() && (owner() || template.createdByUid === state.store.currentUser.uid);
const scheduleLabel = (frequency) =>
  ({ none: t('按需使用'), weekly: t('每周'), monthly: t('每月'), yearly: t('每年') })[frequency];
function templatesView() {
  const templates = (state.snapshot.templates || []).filter((template) =>
    state.showArchived ? template.status === 'archived' : template.status !== 'archived',
  );
  return `<section class="panel plan-section"><div class="section-heading"><h2>${state.showArchived ? t('已归档模板') : t('常用账单')}</h2><button class="text-link" data-action="toggle-archived">${state.showArchived ? t('返回常用模板') : t('查看归档')}</button><button class="button secondary" data-action="new-template">${icon('plus')}${t('新建模板')}</button></div>${templates.length ? `<div class="plan-list">${templates.map((template) => `<div class="plan-row"><div class="plan-info"><strong>${escape(template.title)} ${template.status === 'paused' ? `<span class="badge neutral">${t('已暂停')}</span>` : ''}</strong><small>${scheduleLabel(template.frequency)}${template.startDate ? ' · ' + escape(template.startDate) : ''} · ${t('{name}垫付', { name: escape(memberName(template.payerMemberId)) })}</small></div><strong class="plan-amount">${money(template.amountCents)}</strong><div class="plan-actions">${template.status === 'archived' && canManageTemplate(template) ? `<button class="button secondary small-button" data-template-status="active" data-template-id="${escape(template.id)}">${t('恢复')}</button>` : ''}<button ${template.status === 'archived' ? 'hidden' : ''} class="button secondary small-button" data-use-template="${escape(template.id)}">${t('使用模板')}</button>${canManageTemplate(template) && template.status !== 'archived' ? `<button class="text-link" data-edit-template="${escape(template.id)}">${t('编辑')}</button>${template.frequency !== 'none' ? `<button class="text-link" data-template-status="${template.status === 'paused' ? 'active' : 'paused'}" data-template-id="${escape(template.id)}">${template.status === 'paused' ? t('恢复') : t('暂停')}</button>` : ''}<button class="text-link" data-template-status="archived" data-template-id="${escape(template.id)}">${t('归档')}</button>` : ''}</div></div>`).join('')}</div>` : empty(state.showArchived ? t('没有已归档模板') : t('把常用开销存成模板'), state.showArchived ? '' : t('保存金额和分摊，下次直接使用；设置周期后，到期再确认。'))}</section>`;
}
function draftsView(due) {
  if (!due.length)
    return `<section class="panel">${empty(t('没有待确认的周期账单'), t('设置周期模板后，到期账单会出现在这里。'), `<button class="button secondary" data-action="new-template">${t('新建模板')}</button>`)}</section>`;
  return `<section class="panel plan-section"><div class="section-heading"><h2>${t('到期待确认')}</h2><span class="count-label">${t('{count}笔账单', { count: due.length })}</span></div><p class="form-hint">${t('确认后才计入支出；未发生的开销可以跳过本期。')}</p><div class="plan-list">${due
    .map((draft) => {
      const template = state.snapshot.templates.find((row) => row.id === draft.templateId);
      return `<div class="plan-row"><div class="plan-info"><strong>${escape(template.title)}</strong><small>${escape(draft.date)} · ${scheduleLabel(template.frequency)}</small></div><strong class="plan-amount">${money(template.amountCents)}</strong><div class="plan-actions">${canManageTemplate(template) ? `<button class="button primary small-button" data-confirm-template="${escape(template.id)}" data-occurrence-date="${draft.date}">${t('确认账单')}</button><button class="text-link" data-skip-template="${escape(template.id)}" data-occurrence-date="${draft.date}">${t('跳过本期')}</button>` : `<span class="form-hint">${t('待创建人或管理员确认')}</span>`}</div></div>`;
    })
    .join('')}</div></section>`;
}

export const currentDraftScope = () =>
  state.store && state.snapshot
    ? draftScope(state.store.mode, state.store.currentUser.uid, state.snapshot.ledger.id)
    : null;
export async function renderSavedDrafts() {
  const scope = currentDraftScope(),
    target = $('#saved-drafts');
  try {
    const records = await draftStore.list(scope);
    if (!target.isConnected || scope !== currentDraftScope()) return;
    target.innerHTML = records.length
      ? `<p class="form-hint">${t('草稿保存在此设备，提交后才会进入共同账本。')}</p><div class="plan-list">${records.map((record) => `<div class="plan-row"><div class="plan-info"><strong>${escape(record.title)}</strong><small>${escape(new Intl.DateTimeFormat(getLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(record.updatedAt)))}</small></div><div class="plan-actions">${!archived() ? `<button class="button secondary" data-resume-draft="${escape(record.key)}">${t('继续填写')}</button>` : ''}<button class="text-link danger-link" data-discard-draft="${escape(record.key)}">${t('放弃草稿')}</button></div></div>`).join('')}</div>`
      : empty(t('没有未完成的草稿'), t('填写中的账单会自动保存，稍后可以继续。'));
  } catch {
    if (target.isConnected)
      target.innerHTML = `<p class="form-error">${t('无法读取此设备的草稿，请检查浏览器存储权限。')}</p>`;
  }
}
