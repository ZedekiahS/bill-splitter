// What a person should be reminded about in one ledger. Shared by the server's
// reminder job (Web Push and email) and its tests. Each item has a stable key so
// the same reminder is sent once; debts use a weekly bucket so an unpaid debt is
// mentioned at most once a week.
import { dueOccurrences } from './expense-features.mjs';
import { formatMoney } from './ledger-core.mjs';
import { calendarDate } from './ledger-time.mjs';
import { settlementGroups } from './settlement-plans.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (date) => Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

export function reminderItems(snapshot, uid, { now = new Date(), overdueDays = 7 } = {}) {
  const ledger = snapshot.ledger;
  if (!ledger || ledger.status === 'archived') return [];
  const today = calendarDate(ledger.timeZone, now),
    name = (id) => snapshot.members.find((m) => m.id === id)?.name || '',
    me = snapshot.members.find((m) => m.uid === uid),
    isOwner = ledger.ownerUid === uid,
    items = [];

  if (isOwner)
    for (const claim of snapshot.claims || []) {
      const invite = (snapshot.invites || []).find((i) => i.id === claim.inviteToken);
      if (
        claim.status !== 'pending' ||
        invite?.status !== 'open' ||
        Date.parse(invite.expiresAt) <= now.getTime()
      )
        continue;
      items.push({
        key: `claim:${ledger.id}:${claim.inviteToken}:${claim.uid}`,
        kind: 'claim',
        ledgerId: ledger.id,
        ledgerTitle: ledger.title,
        name: name(invite.memberId) || claim.displayName || '',
      });
    }

  const due = dueOccurrences(snapshot.templates || [], snapshot.occurrences || [], today);
  for (const row of due) {
    const template = snapshot.templates.find((t) => t.id === row.templateId);
    if (!isOwner && template?.createdByUid !== uid) continue;
    items.push({
      key: `due:${ledger.id}:${row.id}`,
      kind: 'due',
      ledgerId: ledger.id,
      ledgerTitle: ledger.title,
      title: template?.title || '',
      date: row.date,
    });
  }

  if (me && overdueDays > 0) {
    const week = Math.floor(dayNumber(today) / 7);
    for (const group of settlementGroups(
      (snapshot.expenses || []).filter((e) => e.status === 'active'),
    )) {
      if (group.fromMemberId !== me.id) continue;
      const oldest = group.expenses[0]?.date;
      const age = oldest ? dayNumber(today) - dayNumber(oldest) : 0;
      if (age < overdueDays) continue;
      items.push({
        key: `owe:${ledger.id}:${group.toMemberId}:${week}`,
        kind: 'owe',
        ledgerId: ledger.id,
        ledgerTitle: ledger.title,
        name: name(group.toMemberId),
        amount: formatMoney(group.totalCents, ledger.currency || 'CNY'),
        days: age,
      });
    }
  }
  return items;
}

const TEXT = {
  zh: {
    title: '账单提醒',
    claim: (i) => `「${i.ledgerTitle}」：${i.name} 申请认领成员，等你核对批准`,
    due: (i) => `「${i.ledgerTitle}」：周期账单「${i.title}」${i.date} 到期，等你确认`,
    owe: (i) => `「${i.ledgerTitle}」：你还欠 ${i.name} ${i.amount}，已经 ${i.days} 天`,
    notice: (i) => `「${i.ledgerTitle}」：${i.name} 说已经转给你 ${i.amount}，请核对后记录收款`,
    more: (first, n) => `${first}（还有 ${n} 项）`,
    open: '打开账本',
    test: '提醒已开启，以后有待处理的账会这样通知你。',
    footer: '可以在「我的账号 → 提醒设置」里关闭这些提醒。',
  },
  en: {
    title: 'Bill reminder',
    claim: (i) => `${i.ledgerTitle}: ${i.name} asked to claim a member and needs your approval`,
    due: (i) =>
      `${i.ledgerTitle}: recurring bill "${i.title}" was due ${i.date} and needs confirming`,
    owe: (i) => `${i.ledgerTitle}: you still owe ${i.name} ${i.amount} (${i.days} days)`,
    notice: (i) =>
      `${i.ledgerTitle}: ${i.name} says they paid you ${i.amount}. Check and record it`,
    more: (first, n) => `${first} (+${n} more)`,
    open: 'Open ledger',
    test: 'Reminders are on. Bills that need you will show up like this.',
    footer: 'You can turn these off in My account → Reminders.',
  },
};
export const reminderText = (language) => TEXT[language === 'en' ? 'en' : 'zh'];

// One notification for a batch of new items; the first item leads.
export function reminderMessage(items, language = 'zh') {
  const text = reminderText(language),
    lines = items.map((item) => text[item.kind](item));
  return {
    title: text.title,
    body: lines.length > 1 ? text.more(lines[0], lines.length - 1) : lines[0],
    lines,
    ledgerId: items[0]?.ledgerId,
    tag: items.length === 1 ? items[0].key : 'bill-splitter-reminders',
  };
}
