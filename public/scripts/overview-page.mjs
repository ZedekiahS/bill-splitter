// Overview page: balances, recent expenses and pending tasks.
import { grossExpenseAmount } from './fx-posting.mjs';
import { projectTypes, consumptionRows, checkedSum } from './expense-analytics.mjs';
import { apiRequest } from './api-store.mjs';
import { t } from './i18n.mjs';
import { memberBalances, expenseDebts, netExpenseAmount } from './ledger-core.mjs';
import { dueOccurrences } from './expense-features.mjs';
import { paymentGroups } from './settlement-plans.mjs';
import { tripSummary, tripPanelMarkup } from './trip-mode.mjs';
import { familyOverviewMarkup } from './family-view.mjs';
import {
  $,
  escape,
  demo,
  state,
  draftStore,
  icon,
  money,
  memberName,
  mine,
  owner,
  archived,
  activeExpenses,
  ledgerDate,
  avatar,
  dateText,
  heading,
  newExpenseButton,
  sortedExpenses,
  sortedPayments,
} from './app-state.mjs';
import { expenseRows, canManageTemplate, currentDraftScope } from './expenses-page.mjs';

function myTotals() {
  const id = mine()?.id;
  let receivable = 0,
    payable = 0;
  for (const e of activeExpenses())
    for (const debt of expenseDebts(e)) {
      if (debt.toMemberId === id) receivable += debt.amountCents;
      if (debt.fromMemberId === id) payable += debt.amountCents;
    }
  return { receivable, payable };
}
export function overview() {
  const s = state.snapshot,
    totals = myTotals(),
    active = activeExpenses();
  const mineSpent = checkedSum(
      consumptionRows(s, { uid: state.store.currentUser.uid, personal: true }).map(
        (r) => r.amountCents,
      ),
    ),
    paid = checkedSum(active.filter((e) => e.payerMemberId === mine()?.id).map(grossExpenseAmount));
  if (s.ledger.projectType === 'family') {
    if (state.familyLedger !== s.ledger.id) {
      state.familyLedger = s.ledger.id;
      state.familyMonth = ledgerDate().slice(0, 7);
    }
    return (
      heading(
        escape(s.ledger.title),
        [t('家庭记账'), t('{count}位成员', { count: s.members.length })].map(escape).join(' · '),
        (archived()
          ? ''
          : `<button class="button secondary" data-action="family-income">${t('记收入')}</button>`) +
          newExpenseButton(),
      ) +
      `<section class="pending-tasks" id="pending-tasks" hidden></section>` +
      familyOverviewMarkup(s, state.familyMonth, {
        money,
        escape,
        canWrite: !archived() && Boolean(mine()),
        recentExpenses: expenseRows(sortedExpenses().slice(0, 5)),
      })
    );
  }
  if (s.ledger.projectType === 'personal' && s.members.length === 1)
    return (
      heading(
        escape(s.ledger.title),
        t('个人日常'),
        `<button class="button secondary" data-view="project-stats">${t('项目统计')}</button>` +
          newExpenseButton(),
      ) +
      `<section id="pending-tasks" class="pending-tasks" hidden></section><div class="report-total"><div><span>${t('我的实际消费')}</span><strong>${money(mineSpent)}</strong></div><button class="text-link" data-view="personal">${t('我的消费')}</button></div><section class="panel"><div class="section-heading"><h2>${t('最近账单')}</h2><button class="text-link" data-view="expenses">${t('查看全部')}</button></div>${expenseRows(sortedExpenses().slice(0, 5))}</section>`
    );
  const effective = paymentGroups(sortedPayments())
    .filter((p) => p.type === 'payment' && !p.reversedBy)
    .slice(0, 3);
  const memberList = s.members
    .slice(0, 4)
    .map(
      (m) =>
        `<div class="member-row">${avatar(m.name)}<div class="member-info"><strong>${escape(m.name)}${m.uid === state.store.currentUser.uid ? ` <span class="me-label">${t('我')}</span>` : ''}</strong><small>${m.uid ? t('已加入') : t('临时成员')}</small></div><span class="member-amount">${balanceLabel(m.id)}</span></div>`,
    )
    .join('');
  return (
    heading(
      escape(s.ledger.title),
      [
        t(projectTypes[s.ledger.projectType || 'general']),
        s.ledger.activityStatus === 'ended' ? t('活动已结束') : null,
        [s.ledger.startDate, s.ledger.endDate].filter(Boolean).join(' — '),
        t('{count}位成员', { count: s.members.length }),
      ]
        .filter(Boolean)
        .map(escape)
        .join(' · '),
      `<button class="button secondary" data-view="project-stats">${icon('chart')}${t('项目统计')}</button>` +
        newExpenseButton(),
    ) +
    (s.ledger.projectType === 'trip' && !archived()
      ? tripPanelMarkup(tripSummary(s, ledgerDate()), {
          t,
          money,
          escape,
          canEnd: owner(),
        })
      : '') +
    `<section class="pending-tasks" id="pending-tasks" hidden></section>
    <div class="ledger-overview">
      <dl class="project-totals">
        <div><dt>${t('项目总开销')}</dt><dd>${money(checkedSum(active.map(netExpenseAmount)))}</dd></div>
        <div><dt>${t('我的实际消费')}</dt><dd>${money(mineSpent)}</dd></div>
        <div><dt>${t('我先付了')}</dt><dd>${money(paid)}</dd></div>
      </dl>
      <section class="balance-strip" aria-label="${t('我的待收待付')}">
        <div class="balance-block">
          <span class="balance-label">${icon('receive')}${t('待收回')}</span>
          <strong class="balance-amount amount-in">${money(totals.receivable)}</strong>
        </div>
        <div class="balance-block">
          <span class="balance-label">${icon('send')}${t('待支付')}</span>
          <strong class="balance-amount">${money(totals.payable)}</strong>
        </div>
        <div class="balance-footer">
          ${totals.receivable > 0 || totals.payable > 0 ? `<p class="form-hint">${t('转账后，由收款人或账本管理员确认到账。')}</p>` : ''}
          <button class="button secondary" data-action="share">${icon('share')}${t('预览结算单')}</button>
          <button class="button primary" data-view="settlements">${t('查看结算')} ${icon('arrow')}</button>
        </div>
      </section>
      <div class="main-column">
    <section class="panel"><div class="section-heading"><h2>${t('最近账单')}</h2><button class="text-link" data-view="expenses">${t('查看全部')} ${icon('arrow')}</button></div>${expenseRows(sortedExpenses().slice(0, 5))}</section>
    <section class="panel-quiet"><div class="section-heading"><h2>${t('最近还款')}</h2><button class="text-link" data-view="settlements">${t('全部记录')}</button></div>${effective.length ? effective.map((p) => `<div class="activity-row"><span class="activity-icon">${icon('check')}</span><div><strong>${escape(memberName(p.fromMemberId))} → ${escape(memberName(p.toMemberId))}</strong><small>${escape(dateText(p.date))} ${t('· 已确认收款')}</small></div><strong>${money(p.amountCents)}</strong></div>`).join('') : `<p class="muted">${t('第一笔收款确认后，记录会出现在这里。')}</p>`}</section></div>
    <aside class="side-column"><section class="panel"><div class="section-heading"><h2>${t('成员净余额')}</h2><span class="count-label">${t('{count}人', { count: s.members.length })}</span></div>${memberList}<button class="button secondary full-width" data-view="members">${icon('people')}${t('管理成员与邀请')}</button></section></aside></div>`
  );
}
export async function renderPendingTasks() {
  const target = $('#pending-tasks'),
    snapshot = state.snapshot,
    scope = currentDraftScope();
  if (!target || archived()) return;
  let drafts = [];
  try {
    drafts = await draftStore.list(scope);
  } catch {}
  if (!target.isConnected || scope !== currentDraftScope()) return;
  const due = dueOccurrences(
    snapshot.templates || [],
    snapshot.occurrences || [],
    ledgerDate(),
  ).filter((row) => {
    const template = snapshot.templates.find((t) => t.id === row.templateId);
    return canManageTemplate(template);
  });
  const claims = (snapshot.claims || []).filter(
    (c) =>
      c.status === 'pending' &&
      snapshot.invites.some(
        (i) =>
          i.id === c.inviteToken && i.status === 'open' && Date.parse(i.expiresAt) > Date.now(),
      ),
  );
  let replies = [];
  if (state.store?.mode === 'api' && !demo)
    try {
      ({ responses: replies } = await apiRequest(
        `/api/ledgers/${encodeURIComponent(snapshot.ledger.id)}/statement-responses`,
      ));
    } catch {}
  if (!target.isConnected || scope !== currentDraftScope()) return;
  const replyRows = replies.map((r) =>
    r.kind === 'paid'
      ? `<p class="statement-reply">${t('{from} 通过结算链接说已转给 {to} {amount}', { from: escape(memberName(r.fromMemberId)), to: escape(memberName(r.toMemberId)), amount: money(r.amountCents) })}${r.note ? ` · ${escape(r.note)}` : ''} <button class="text-link" data-response-id="${escape(r.id)}" data-response-amount="${r.amountCents}" data-batch-from="${escape(r.fromMemberId)}" data-batch-to="${escape(r.toMemberId)}">${t('记录收款')}</button> <button class="text-link" data-close-response="${escape(r.id)}">${t('忽略')}</button></p>`
      : `<p class="statement-reply">${t('{from} 通过结算链接确认了账目（共 {amount}）', { from: escape(memberName(r.fromMemberId)), amount: money(r.amountCents) })} <button class="text-link" data-close-response="${escape(r.id)}">${t('知道了')}</button></p>`,
  );
  const actions = [
    ...replyRows,
    drafts.length
      ? `<button class="text-link" data-pending="saved-drafts">${t('继续 {count} 份草稿', { count: drafts.length })}</button>`
      : '',
    due.length
      ? `<button class="text-link" data-pending="drafts">${t('确认 {count} 笔周期账单', { count: due.length })}</button>`
      : '',
    claims.length
      ? `<button class="text-link" data-view="members">${t('处理 {count} 条认领申请', { count: claims.length })}</button>`
      : '',
  ].filter(Boolean);
  target.hidden = !actions.length;
  target.innerHTML = actions.length ? `<h2>${t('待处理')}</h2>${actions.join('')}` : '';
}
export function balanceLabel(id) {
  const b = memberBalances(state.snapshot).find((x) => x.memberId === id)?.balanceCents || 0;
  return b === 0
    ? `<span class="muted">${t('已平衡')}</span>`
    : b > 0
      ? `<span class="amount-in">${t('待收')} ${money(b)}</span>`
      : `${t('待付')} ${money(-b)}`;
}
