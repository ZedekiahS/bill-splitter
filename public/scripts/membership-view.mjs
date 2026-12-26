import { formatMoney } from './ledger-core.mjs';
import { departureTemplates } from './ledger-membership.mjs';
import { getLanguage, t, translateError } from './i18n.mjs';

export function transferTargets(snapshot, uid) {
  return snapshot.members.filter(
    (m) =>
      m.uid &&
      m.uid !== uid &&
      !m.departedAt &&
      m.status !== 'inactive' &&
      snapshot.ledger.memberUids.includes(m.uid),
  );
}

export function openMembershipChange({
  store,
  snapshot,
  transfer,
  escape,
  openDialog,
  errorSlot,
  submitForm,
  finishSave,
  onLeft,
}) {
  const ledgerId = snapshot.ledger.id;
  const targets = transferTargets(snapshot, store.currentUser.uid);
  const title = t(transfer ? '移交账本管理员' : '退出账本');
  const text = transfer
    ? t('接任者可以审批邀请、管理成员和确认结算。移交后，你仍是普通成员。')
    : [
        t('退出后无法查看新账或附件。你仍可在「我的账号」查看本人旧账的最新待收、待付。'),
        t('退出后收到还款，请联系账本管理员确认收款。'),
      ].join(' ');
  const memberId = snapshot.members.find((m) => m.uid === store.currentUser.uid)?.id;
  let reviewed = transfer ? [] : departureTemplates(snapshot.templates, memberId);
  const pausedMarkup = () =>
    reviewed.length
      ? `<p>${t('退出时将暂停以下包含你的周期模板，已有账单和分摊金额保留。')}</p><ul>${reviewed.map((row) => `<li>${escape(row.title)}</li>`).join('')}</ul>`
      : `<p>${t('本次退出无需暂停周期模板。')}</p>`;
  const select = transfer
    ? `<label class="form-field"><span>${t('接任管理员')}</span><select required class="form-select" name="newOwner"><option value="">${t('请选择成员')}</option>${targets.map((m) => `<option value="${escape(m.id)}">${escape(m.name)}</option>`).join('')}</select></label>`
    : `<section data-exit-templates>${pausedMarkup()}</section>`;
  const body =
    transfer && !targets.length
      ? `<p>${t('请先邀请一位成员加入账本。')}</p>`
      : `<form><p>${text}</p>${select}${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('返回')}</button><button class="button primary" type="submit">${t(transfer ? '确认移交' : '确认退出')}</button></div></form>`;
  const dialog = openDialog(title, body, '', false, { endOnLeave: true });
  const form = dialog.element.querySelector('form');
  form?.addEventListener('submit', (event) =>
    submitForm(
      event,
      async (data) => {
        if (!dialog.canSubmit(form)) return;
        if (transfer) await store.transferOwnership(ledgerId, data.get('newOwner'));
        else {
          try {
            await store.leaveLedger(ledgerId, reviewed);
          } catch (error) {
            if ((error.status ?? error.statusCode) === 409 && dialog.canSubmit(form)) {
              const latest = await store.loadLedger(ledgerId);
              if (!dialog.canSubmit(form)) return;
              reviewed = departureTemplates(latest.templates, memberId);
              form.querySelector('[data-exit-templates]').innerHTML = pausedMarkup();
            }
            throw error;
          }
          onLeft(ledgerId);
        }
        await finishSave(
          t(transfer ? '账本管理员已移交。' : '已退出账本。'),
          undefined,
          dialog.isCurrent,
        );
      },
      dialog.isCurrent,
    ),
  );
}

export async function showDepartedStatements(store, openDialog, escape) {
  const dialog = openDialog(
    t('已退出账本的结算'),
    `<div data-departures role="status">${t('正在加载')}</div>`,
    '',
    false,
    { endOnLeave: true },
  );
  const panel = dialog.element.querySelector('[data-departures]');
  try {
    const statements = await store.departedStatements();
    if (!dialog.isCurrent()) return;
    panel.innerHTML = statements.length
      ? statements
          .map((statement) => {
            const date = new Date(statement.leftAt).toLocaleDateString(getLanguage());
            const groups = ['pay', 'receive']
              .map((direction) => {
                const rows = statement[direction];
                return rows.length
                  ? `<h4>${t(direction === 'pay' ? '我要付给谁' : '谁需要付给我')}</h4>${rows.map((row) => `<div class="settlement-line"><span>${escape(row.name)}</span><strong>${escape(formatMoney(row.amountCents, statement.currency))}</strong></div>`).join('')}`
                  : '';
              })
              .join('');
            const hint = statement.receive.length
              ? `<p class="form-hint">${t('退出后收到还款，请联系账本管理员确认收款。')}</p>`
              : '';
            return `<section><h3>${escape(statement.title)}</h3><p class="form-hint">${t('退出日期：{date}', { date: escape(date) })}</p>${groups || `<p>${t('没有未结清的往来。')}</p>`}${hint}</section>`;
          })
          .join('')
      : `<p>${t('没有已退出的账本。')}</p>`;
  } catch (error) {
    if (dialog.isCurrent()) panel.textContent = translateError(error);
  }
}
