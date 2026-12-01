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
function render() {
  if (!summary) {
    panel.textContent = t(notice);
    return;
  }
  panel.replaceChildren(element('h2', summary.name));
  const time = element(
    'time',
    t('上次刷新：{time}', { time: refreshedAt.toLocaleString(getLanguage()) }),
  );
  time.dateTime = refreshedAt.toISOString();
  panel.append(time);
  for (const [heading, rows] of [
    ['待付给', summary.pay],
    ['待收自', summary.receive],
  ]) {
    panel.append(element('h3', t(heading)));
    if (!rows.length) {
      panel.append(element('p', t('没有待结款项。')));
      continue;
    }
    const list = document.createElement('ul');
    for (const row of rows)
      list.append(
        element(
          'li',
          `${row.name} · ${formatMoney(row.amountCents, summary.currency)} ${summary.currency}`,
        ),
      );
    panel.append(list);
  }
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
