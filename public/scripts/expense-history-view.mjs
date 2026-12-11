import { splitTermsMarkup } from './adjustment-entry.mjs';
import { categories } from './expense-analytics.mjs';
import { t, getLanguage } from './i18n.mjs';
import { formatMoney, consumptionShares } from './ledger-core.mjs';
import { receiptMarkup } from './receipt-viewer.mjs';
import { fxDetailsMarkup } from './expense-fx.mjs';
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const types = {
  'fx-posted': '登记实际扣款',
  created: '创建账单',
  updated: '更正账单',
  payment: '确认收款',
  'payment-reversed': '撤销收款',
  reversed: '撤销账单',
  refund: '商家退款',
  'refund-reversed': '撤销退款记录',
};
export function historyMarkup(snapshot, expenseId) {
  const name = (id) => snapshot.members.find((member) => member.id === id)?.name || t('成员');
  const money = (value) => formatMoney(value, snapshot.ledger.currency);
  const version = (record, label) =>
    `<section class="history-version"><h4>${t(label)}</h4><dl><dt>${t('账单名称')}</dt><dd>${escape(record.title)}</dd><dt>${t('日期')}</dt><dd>${escape(record.date)}</dd><dt>${t('金额')}</dt><dd>${money(record.amountCents)}</dd><dt>${t('垫付人')}</dt><dd>${escape(name(record.payerMemberId))}</dd><dt>${t('每个人的份额')}</dt><dd>${Object.entries(
      consumptionShares(record),
    )
      .map(([id, cents]) => `${escape(name(id))} ${money(cents)}`)
      .join(
        '<br>',
      )}</dd>${record.items?.length ? `<dt>${t('消费明细')}</dt><dd>${record.items.map((item) => `${escape(item.title)} · ${t(categories[item.category ?? record.category ?? 'uncategorized'])} · ${money(item.amountCents)} · ${item.memberIds.map((id) => escape(name(id))).join('、')}`).join('<br>')}</dd>` : ''}<dt>${t('分类')}</dt><dd>${t(categories[record.category || 'uncategorized'])}</dd><dt>${t('备注')}</dt><dd class="history-note">${escape(record.note) || '—'}</dd></dl>${splitTermsMarkup(record, { money, memberName: name, escape })}${fxDetailsMarkup(record, snapshot.ledger.currency)}${receiptMarkup(record.receipts)}</section>`;
  const events = snapshot.expenses
    .filter((expense) => !expenseId || expense.id === expenseId)
    .flatMap((expense) =>
      (expense.history || []).map((event, index) => ({ event, expense, index })),
    )
    .sort((a, b) => String(b.event.at).localeCompare(String(a.event.at)) || b.index - a.index);
  if (!events.length) return `<p class="muted">${t('还没有操作记录。')}</p>`;
  return `<ol class="activity-list">${events
    .map(({ event, expense }) => {
      const at = event.at
        ? new Intl.DateTimeFormat(getLanguage() === 'en' ? 'en-US' : 'zh-CN', {
            dateStyle: 'medium',
            timeStyle: 'medium',
          }).format(new Date(event.at))
        : t('时间未记录');
      return `<li class="activity-entry"><div class="activity-heading"><strong>${t(event.netSettlement ? (event.type === 'payment' ? '双向净额结算' : '撤销双向净额结算') : types[event.type] || '操作记录')}</strong><time datetime="${escape(event.at || '')}">${escape(at)}</time></div><p class="activity-actor">${escape(event.actorName) || t('操作人未记录')}${expenseId ? '' : ` · ${escape(expense.title)}`}</p>${event.type === 'fx-posted' ? `<p>${money(event.previousCents)} → ${money(event.postedCents)}</p>` : ''}${event.reason ? `<p class="history-note">${escape(event.reason)}</p>` : ''}${event.amountCents ? `<p>${event.type.startsWith('refund') ? t('商家退款') : escape(name(event.fromMemberId))} → ${escape(name(event.toMemberId))} <strong>${event.netSettlement ? t('抵扣 {offset}，实际转账 {cash}', { offset: money(event.amountCents - event.cashCents), cash: money(event.cashCents) }) : money(event.amountCents)}</strong></p>${event.note ? `<p class="history-note">${escape(event.note)}</p>` : ''}` : ''}${
        event.type.startsWith('refund')
          ? `<p>${escape(event.date || '')} · ${Object.entries(event.benefits || {})
              .filter(([, v]) => v)
              .map(([id, v]) => `${escape(name(id))} ${money(v)}`)
              .join(' · ')}</p>`
          : ''
      }${event.before ? `<details data-history-id="${escape(event.id)}"><summary>${t('查看更正前后')}</summary><div class="history-versions">${version(event.before, '更正前')}${version(event.after, '更正后')}</div></details>` : event.after ? `<details data-history-id="${escape(event.id)}"><summary>${t('查看原始账单')}</summary>${version(event.after, '原始账单')}</details>` : ''}</li>`;
    })
    .join('')}</ol>`;
}
