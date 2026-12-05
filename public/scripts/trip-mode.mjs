import { checkedSum, categories } from './expense-analytics.mjs';
import {
  consumptionShares,
  expensePieces,
  netExpenseAmount,
  validateDate,
} from './ledger-core.mjs';

const DAY = 86400000;
const dayNumber = (date) => Date.parse(date + 'T00:00:00Z') / DAY;
const addDays = (date, n) => new Date((dayNumber(date) + n) * DAY).toISOString().slice(0, 10);

// A trip ledger's running summary: which day it is, spending per day, per person, per category.
export function tripSummary(snapshot, today) {
  validateDate(today);
  const ledger = snapshot.ledger,
    active = snapshot.expenses.filter((e) => e.status === 'active'),
    dates = active.map((e) => e.date).sort(),
    start = ledger.startDate || dates[0] || today,
    lastSpend = dates.at(-1) || start,
    end = ledger.endDate || (lastSpend > today ? lastSpend : today < start ? start : today),
    dayCount = Math.max(1, dayNumber(end) - dayNumber(start) + 1),
    dayIndex =
      today < start ? 0 : today > end ? dayCount + 1 : dayNumber(today) - dayNumber(start) + 1;
  const byDay = new Map(),
    byCategory = new Map(),
    people = new Map(snapshot.members.map((m) => [m.id, { consumedCents: 0, paidCents: 0 }]));
  const bump = (map, key, cents) => map.set(key, checkedSum([map.get(key) || 0, cents]));
  for (const expense of active) {
    const amount = netExpenseAmount(expense);
    bump(byDay, expense.date, amount);
    for (const piece of expensePieces(expense))
      bump(byCategory, piece.category || 'uncategorized', piece.amountCents);
    const payer = people.get(expense.payerMemberId);
    if (payer) payer.paidCents = checkedSum([payer.paidCents, amount]);
    for (const [id, cents] of Object.entries(consumptionShares(expense))) {
      const person = people.get(id);
      if (person) person.consumedCents = checkedSum([person.consumedCents, cents]);
    }
  }
  const totalCents = checkedSum([...byDay.values()]),
    days = [];
  for (let i = 0; i < Math.min(dayCount, 60); i += 1) {
    const date = addDays(start, i);
    days.push({ date, amountCents: byDay.get(date) || 0 });
  }
  const elapsed = Math.max(1, Math.min(dayCount, dayIndex || 1));
  return {
    title: ledger.title,
    currency: ledger.currency,
    tripCurrency: ledger.tripCurrency || null,
    ended: ledger.activityStatus === 'ended',
    start,
    end,
    dayCount,
    dayIndex,
    totalCents,
    todayCents: byDay.get(today) || 0,
    dailyAverageCents: Math.round(totalCents / elapsed),
    expenseCount: active.length,
    days,
    categories: [...byCategory]
      .filter(([, cents]) => cents > 0)
      .map(([id, amountCents]) => ({ id, label: categories[id] || categories.other, amountCents }))
      .sort((a, b) => b.amountCents - a.amountCents),
    people: snapshot.members
      .filter((m) => m.status !== 'departed' || people.get(m.id).consumedCents)
      .map((m) => ({ memberId: m.id, name: m.name, ...people.get(m.id) }))
      .sort((a, b) => b.consumedCents - a.consumedCents),
  };
}

export function tripDayLabel(summary, t) {
  if (summary.ended) return t('旅行已结束 · 共{count}天', { count: summary.dayCount });
  if (summary.dayIndex === 0) return t('旅行还没开始');
  if (summary.dayIndex > summary.dayCount) return t('旅行已过结束日期');
  return t('第{day}天 / 共{count}天', { day: summary.dayIndex, count: summary.dayCount });
}

// Draws a shareable summary card. Works on HTMLCanvasElement and OffscreenCanvas.
export function drawTripCard(canvas, summary, { t, money, scale = 2 }) {
  const width = 720,
    rows = summary.people.slice(0, 8),
    cats = summary.categories.slice(0, 4),
    height = 360 + rows.length * 44 + (cats.length ? 70 : 0);
  canvas.width = width * scale;
  canvas.height = height * scale;
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  const font = (size, weight = 400) =>
    `${weight} ${size}px -apple-system, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;
  g.fillStyle = '#f5f1e8';
  g.fillRect(0, 0, width, height);
  g.fillStyle = '#1f3a34';
  g.fillRect(0, 0, width, 150);
  g.fillStyle = '#ffffff';
  g.font = font(16);
  g.fillText(t('旅行账单小结'), 40, 48);
  g.font = font(30, 700);
  g.fillText(clip(g, summary.title, width - 80), 40, 92);
  g.font = font(16);
  g.fillText(
    `${summary.start} — ${summary.end} · ${t('{count}天', { count: summary.dayCount })}`,
    40,
    126,
  );
  g.fillStyle = '#1f2a28';
  const stat = (x, label, value) => {
    g.font = font(14);
    g.fillStyle = '#6b6b63';
    g.fillText(label, x, 192);
    g.font = font(26, 700);
    g.fillStyle = '#1f2a28';
    g.fillText(value, x, 226);
  };
  stat(40, t('总花费'), money(summary.totalCents));
  stat(280, t('日均'), money(summary.dailyAverageCents));
  stat(500, t('账单'), String(summary.expenseCount));
  let y = 270;
  if (cats.length) {
    g.font = font(15);
    g.fillStyle = '#4a4a44';
    g.fillText(
      clip(g, cats.map((c) => `${t(c.label)} ${money(c.amountCents)}`).join('   '), width - 80),
      40,
      y + 10,
    );
    y += 70;
  }
  g.font = font(14);
  g.fillStyle = '#6b6b63';
  g.fillText(t('成员'), 40, y);
  g.fillText(t('实际消费'), 400, y);
  g.fillText(t('先付了'), 560, y);
  y += 12;
  for (const person of rows) {
    g.strokeStyle = '#ddd6c6';
    g.beginPath();
    g.moveTo(40, y);
    g.lineTo(width - 40, y);
    g.stroke();
    y += 30;
    g.font = font(17, 600);
    g.fillStyle = '#1f2a28';
    g.fillText(clip(g, person.name, 330), 40, y);
    g.font = font(17);
    g.fillText(money(person.consumedCents), 400, y);
    g.fillText(money(person.paidCents), 560, y);
    y += 14;
  }
  g.font = font(13);
  g.fillStyle = '#8a8a80';
  g.fillText(t('由 分账本 生成'), 40, height - 24);
  return canvas;
}
function clip(g, text, max) {
  if (g.measureText(text).width <= max) return text;
  let s = text;
  while (s.length > 1 && g.measureText(s + '…').width > max) s = s.slice(0, -1);
  return s + '…';
}

export function tripPanelMarkup(summary, { t, money, escape, canEnd }) {
  const peak = Math.max(1, ...summary.days.map((d) => d.amountCents));
  const bars = summary.days
    .map(
      (d) =>
        `<span class="trip-bar" title="${escape(d.date)} ${escape(money(d.amountCents))}" style="--h:${Math.round((d.amountCents / peak) * 100)}%"></span>`,
    )
    .join('');
  const actions = [
    `<button class="button secondary small-button" data-action="trip-share">${t('分享旅行小结')}</button>`,
    summary.ended
      ? `<button class="button secondary small-button" data-view="settlements">${t('去结算')}</button>`
      : canEnd
        ? `<button class="button primary small-button" data-action="trip-end">${t('结束旅行并结算')}</button>`
        : '',
  ].join('');
  return `<section class="panel trip-panel" aria-label="${t('旅行模式')}"><div class="section-heading"><h2>${t('旅行模式')}</h2><span class="count-label">${escape(tripDayLabel(summary, t))}</span></div><dl class="trip-stats"><div><dt>${t('今天花了')}</dt><dd>${money(summary.todayCents)}</dd></div><div><dt>${t('日均')}</dt><dd>${money(summary.dailyAverageCents)}</dd></div><div><dt>${t('总花费')}</dt><dd>${money(summary.totalCents)}</dd></div></dl>${summary.expenseCount ? `<div class="trip-bars" aria-hidden="true">${bars}</div>` : ''}${summary.tripCurrency ? `<p class="form-hint">${t('新账单默认用 {currency} 记账，会按当天参考汇率折算。', { currency: escape(summary.tripCurrency) })}</p>` : ''}<div class="trip-actions">${actions}</div></section>`;
}

export async function shareTripCard(summary, { t, money, downloadBlob }) {
  const canvas = drawTripCard(document.createElement('canvas'), summary, { t, money });
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(t('无法生成图片。'));
  const name = `${summary.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40) || 'trip'}.png`,
    file = typeof File === 'function' ? new File([blob], name, { type: 'image/png' }) : null;
  if (file && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: summary.title });
      return 'shared';
    } catch (error) {
      if (error?.name === 'AbortError') return 'cancelled';
    }
  }
  downloadBlob(blob, name);
  return 'downloaded';
}
