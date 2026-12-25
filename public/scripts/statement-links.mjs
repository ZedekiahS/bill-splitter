import { publicUrl } from './api-config.mjs';
import { apiRequest } from './api-store.mjs';
import { getLanguage, registerMessages, t, translateError } from './i18n.mjs';
import messages from './statement-messages.mjs';
registerMessages(messages);

export function mountStatementLinks(anchor, ledgerId, members, selectedId) {
  if (!members.length) return;
  const panel = document.createElement('details');
  panel.className = 'entry-extras';
  panel.innerHTML = `<summary>${t('个人结算链接')}</summary>
    <label class="form-field"><span>${t('查看对象')}</span><select class="form-select"></select></label>
    <p class="form-hint">${t('无需登录即可查看此人的待付、待收，以及往来成员和账本管理员的称呼。链接 7 天内有效，可随时撤销。')}</p>
    <p role="status"></p>
    <input class="form-input" type="url" aria-label="${t('个人结算链接')}" readonly hidden>
    <label class="checkbox-field"><input type="checkbox" name="includeDetails">${t('附上本人明细（账单名称、日期与金额）')}</label>
    <label class="checkbox-field"><input type="checkbox" name="allowReplies">${t('允许持有人确认账目和申报已转账')}</label>
    <div class="form-actions">
      <button type="button" class="button secondary" data-command="retry" hidden>${t('重新获取链接状态')}</button>
      <button type="button" class="button primary" data-command="create" hidden>${t('生成结算链接')}</button>
      <button type="button" class="button secondary" data-command="copy" hidden>${t('复制链接')}</button>
      <button type="button" class="text-link" data-command="revoke" hidden>${t('撤销链接')}</button>
    </div>`;
  anchor.after(panel);
  const memberSelect = panel.querySelector('select'),
    address = panel.querySelector('input[type=url]'),
    includeDetails = panel.querySelector('[name=includeDetails]'),
    allowReplies = panel.querySelector('[name=allowReplies]'),
    status = panel.querySelector('[role=status]');
  for (const member of members) memberSelect.add(new Option(member.name, member.id));
  if (members.some((member) => member.id === selectedId)) memberSelect.value = selectedId;
  const button = (name) => panel.querySelector(`[data-command="${name}"]`);
  let loaded = false,
    link = null;
  async function request(action) {
    memberSelect.disabled = true;
    includeDetails.disabled = allowReplies.disabled = true;
    panel.querySelectorAll('button').forEach((control) => (control.disabled = true));
    const route = `/api/ledgers/${encodeURIComponent(ledgerId)}/statement-links/${encodeURIComponent(memberSelect.value)}`;
    try {
      if (action === 'create') {
        const created = await apiRequest(route, {
          method: 'POST',
          body: { canReply: allowReplies.checked, includeDetails: includeDetails.checked },
        });
        const url = publicUrl('statement.html');
        url.hash = created.token;
        address.value = url.href;
        link = created.link;
      } else {
        address.value = '';
        if (action === 'revoke')
          await apiRequest(route + '/revoke', { method: 'POST', body: { linkId: link.id } });
        ({ link } = await apiRequest(route));
      }
      includeDetails.checked = Boolean(link?.includeDetails);
      allowReplies.checked = Boolean(link?.canReply);
      loaded = true;
      status.textContent = link
        ? t('有效期至 {time}', { time: new Date(link.expiresAt).toLocaleString(getLanguage()) })
        : t('没有有效链接。');
    } catch (error) {
      loaded = false;
      link = null;
      address.value = '';
      status.textContent = translateError(error);
    } finally {
      address.hidden = !address.value;
      button('copy').hidden = address.hidden;
      button('revoke').hidden = !link;
      button('create').hidden = !loaded || Boolean(link);
      button('retry').hidden = loaded;
      panel.querySelectorAll('button').forEach((control) => (control.disabled = false));
      includeDetails.disabled = allowReplies.disabled = !loaded || Boolean(link);
      memberSelect.disabled = false;
    }
  }
  panel.addEventListener('toggle', () => {
    if (panel.open && !loaded && !memberSelect.disabled) request('status');
  });
  memberSelect.addEventListener('change', () => request('status'));
  for (const action of ['retry', 'create', 'revoke'])
    button(action).onclick = () => request(action);
  button('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(address.value);
      status.textContent = t('已复制链接。');
    } catch {
      address.focus();
      address.select();
      status.textContent = t('浏览器未允许复制，请选中文本手动复制。');
    }
  };
}
