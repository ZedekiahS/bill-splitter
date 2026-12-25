import { formatMoney } from './ledger-core.mjs';
import { getLanguage, registerMessages, setLanguage, t, translatePage } from './i18n.mjs';
import messages from './statement-messages.mjs';
registerMessages(messages);
translatePage();
const panel = document.querySelector('#statement'),
  language = document.querySelector('#language');
language.value = getLanguage();
language.onchange = () => setLanguage(language.value);
let summary = null,
  notice = '正在读取结算单…',
  generation = 0,
  refreshedAt,
  needsForegroundRefresh = document.hidden;
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function button(text, className = 'button secondary') {
  const node = element('button', t(text));
  node.type = 'button';
  node.className = className;
  return node;
}
const money = (cents) => `${formatMoney(cents, summary.currency)} ${summary.currency}`;
async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Bill-Splitter': '1' },
    body: JSON.stringify({ token: location.hash.slice(1), ...body }),
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message || '服务暂时不可用，请稍后重试。');
  }
  return response;
}
function status(text) {
  const node = element('p', t(text));
  node.className = 'form-hint';
  node.setAttribute('role', 'status');
  return node;
}
async function respond(body, node, done) {
  node.disabled = true;
  try {
    await post('/api/statement/respond', body);
    await load();
    panel.prepend(status(done));
  } catch (error) {
    node.disabled = false;
    node.after(status(error.message));
  }
}
function payForm(row, item) {
  const form = document.createElement('form');
  form.className = 'statement-pay-form';
  const label = element('label', t('转了多少'));
  label.className = 'form-field';
  const amount = document.createElement('input');
  amount.className = 'form-input';
  amount.inputMode = 'decimal';
  amount.required = true;
  amount.value = (row.amountCents / 100).toFixed(2);
  label.append(amount);
  const noteLabel = element('label', t('备注（选填）'));
  noteLabel.className = 'form-field';
  const note = document.createElement('input');
  note.className = 'form-input';
  note.maxLength = 200;
  noteLabel.append(note);
  const submit = button('告诉对方我已转账', 'button primary');
  submit.type = 'submit';
  form.append(label, noteLabel, submit);
  form.onsubmit = (event) => {
    event.preventDefault();
    const cents = Math.round(Number(amount.value.replace(/[^\d.]/g, '')) * 100);
    respond(
      { kind: 'paid', toMemberId: row.memberId, amountCents: cents, note: note.value },
      submit,
      '已告诉对方。对方确认收款后，这笔才会从账上结清。',
    );
  };
  item.append(form);
  amount.focus();
}
function render() {
  if (!summary) {
    panel.textContent = t(notice);
    return;
  }
  panel.replaceChildren(element('h2', summary.name));
  if (summary.ledger && summary.owner) {
    const intro = element(
      'p',
      t('{owner} 用 Bill Splitter 记录「{ledger}」的共同开销。这里是 {name} 还没结清的部分。', {
        owner: summary.owner,
        ledger: summary.ledger,
        name: summary.name,
      }),
    );
    intro.className = 'statement-intro';
    panel.append(intro);
  }
  const time = element(
    'time',
    t('上次刷新：{time}', { time: refreshedAt.toLocaleString(getLanguage()) }),
  );
  time.dateTime = refreshedAt.toISOString();
  panel.append(time);
  for (const [heading, rows, payable] of [
    ['待付给', summary.pay, true],
    ['待收自', summary.receive, false],
  ]) {
    panel.append(element('h3', t(heading)));
    if (!rows.length) {
      panel.append(element('p', t('没有待结款项。')));
      continue;
    }
    const list = document.createElement('ul');
    list.className = 'statement-list';
    for (const row of rows) {
      const item = element('li', `${row.name} · ${money(row.amountCents)}`);
      if (row.details?.length) {
        const details = document.createElement('details');
        details.append(element('summary', t('查看待结明细')));
        const lines = document.createElement('ul');
        for (const line of row.details) {
          const ownShare = payable !== line.refundDue;
          const balance = t(line.refundDue ? '应退 {amount}' : '待结 {amount}', {
            amount: money(line.remainingCents),
          });
          lines.append(
            element(
              'li',
              `${line.date} · ${line.title} · ${t(ownShare ? '本人应摊 {amount}' : '对方应摊 {amount}', { amount: money(line.shareCents) })} · ${t(ownShare ? '本人已结净额 {amount}' : '对方已结净额 {amount}', { amount: money(line.paidCents) })} · ${balance}`,
            ),
          );
        }
        details.append(lines);
        item.append(details);
      }
      if (summary.canReply && payable && row.memberId) {
        const actions = document.createElement('div');
        actions.className = 'form-actions';
        const paid = button('我已转账');
        paid.onclick = () => {
          paid.disabled = true;
          payForm(row, item);
        };
        actions.append(paid);
        item.append(actions);
      }
      list.append(item);
    }
    panel.append(list);
  }
  if (summary.canReply && summary.pay.length) {
    const confirm = button('账目没问题，我确认', 'button primary');
    confirm.onclick = () =>
      respond({ kind: 'confirm' }, confirm, '已告诉账本管理员你确认了这些账目。');
    panel.append(confirm);
  }
  const sent = (summary.responses || []).filter((r) => r.status === 'open');
  if (sent.length) {
    panel.append(element('h3', t('已发送的回复')));
    const list = document.createElement('ul');
    for (const r of sent)
      list.append(
        element(
          'li',
          r.kind === 'paid'
            ? t('告诉 {name} 已转 {amount}，等待对方确认收款', {
                name: r.toName,
                amount: money(r.amountCents),
              })
            : t('确认了账目（共 {amount}）', { amount: money(r.amountCents) }),
        ),
      );
    panel.append(list);
  }
  if (summary.canReply)
    panel.append(status('这里的回复不会直接改动账目，由收款人在应用里确认收款。'));
}
async function load() {
  const current = ++generation,
    token = location.hash.slice(1);
  summary = null;
  notice = '正在读取结算单…';
  render();
  if (!/^[\w-]{43}$/.test(token)) {
    notice = '结算链接无效或已过期。';
    render();
    return;
  }
  try {
    const response = await fetch('/api/statement/view', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bill-Splitter': '1' },
      body: JSON.stringify({ token }),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    const data = await response.json();
    if (current !== generation) return;
    if (response.ok) {
      summary = data;
      refreshedAt = new Date();
    } else
      notice = response.status === 404 ? '结算链接无效或已过期。' : '服务暂时不可用，请稍后重试。';
  } catch {
    if (current !== generation) return;
    notice = '网络连接失败，请检查网络后重试。';
  }
  render();
}
document.addEventListener('languagechange', render);
document.querySelector('#reload').onclick = load;
window.addEventListener('hashchange', load);
function suspend() {
  needsForegroundRefresh = true;
  generation++;
  summary = null;
  notice = '正在读取结算单…';
  panel.replaceChildren();
}
function refreshOnReturn() {
  if (!document.hidden && needsForegroundRefresh) {
    needsForegroundRefresh = false;
    load();
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) suspend();
  else refreshOnReturn();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) refreshOnReturn();
});
window.addEventListener('pagehide', suspend);
load();
