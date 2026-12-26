// Ledger-level dialogs: create, project settings, sharing and statements,
// archive and restore, import and time zone.
import { bindProjectOptions, openLedgerCreation } from './ledger-creation.mjs';
import { projectTypes } from './expense-analytics.mjs';
import { apiRequest, apiFetch, uploadBackup } from './api-store.mjs';
import { t, getLanguage } from './i18n.mjs';
import { formatMoney, settlementText } from './ledger-core.mjs';
import { settlementGroups } from './settlement-plans.mjs';
import { mountStatementLinks } from './statement-links.mjs';
import { csvImportFile } from './csv-import-view.mjs';
import { expenseCurrencies } from './exchange-rate.mjs';
import { ledgerExport, exportFileName } from './ledger-export.mjs';
import {
  $,
  escape,
  demo,
  state,
  money,
  memberName,
  mine,
  owner,
  archived,
  activeExpenses,
  outstanding,
  ledgerDate,
  toast,
  errorMessage,
} from './app-state.mjs';
import {
  setDialogRefresh,
  showSignIn,
  render,
  openDialog,
  formError,
  errorSlot,
  finishSave,
  forgetLedger,
  submitForm,
  confirmAction,
  copyText,
  downloadBlob,
} from './app-shell.mjs';
import { newExpense } from './expense-dialogs.mjs';

function projectFields(ledger = {}) {
  return `<label class="form-field"><span class="field-label">${t('账本类型')}</span><select class="form-select" name="projectType">${Object.entries(
    projectTypes,
  )
    .map(
      ([id, label]) =>
        `<option value="${id}" ${id === (ledger.projectType || 'general') ? 'selected' : ''}>${t(label)}</option>`,
    )
    .join(
      '',
    )}</select></label><details class="project-options"><summary>${t('活动日期与默认外币（选填）')}</summary><div class="form-grid"><label class="form-field"><span class="field-label">${t('活动开始')}</span><input class="form-input" type="date" name="startDate" value="${escape(ledger.startDate || '')}"></label><label class="form-field"><span class="field-label">${t('活动结束')}</span><input class="form-input" type="date" name="endDate" value="${escape(ledger.endDate || '')}"></label></div><label class="form-field"><span class="field-label">${t('默认外币')}</span><select class="form-select" name="tripCurrency"><option value="">${t('不使用')}</option>${expenseCurrencies
    .filter((code) => code !== ledger.currency || code === ledger.tripCurrency)
    .map(
      (code) =>
        `<option value="${code}" ${code === ledger.tripCurrency ? 'selected' : ''}>${code}</option>`,
    )
    .join('')}</select></label></details>`;
}
export function projectSettings() {
  const ledger = state.snapshot.ledger;
  openDialog(
    t('项目与账本设置'),
    `<form id="project-form"><label class="form-field"><span class="field-label">${t('账本名称')}</span><input class="form-input" name="title" required maxlength="120" value="${escape(ledger.title)}"></label>${projectFields(ledger)}<label class="form-field"><span class="field-label">${t('活动状态')}</span><select class="form-select" name="activityStatus"><option value="ongoing">${t('进行中')}</option><option value="ended" ${ledger.activityStatus === 'ended' ? 'selected' : ''}>${t('已结束')}</option></select></label><p class="form-hint">${t('活动结束后仍可补账和还款；全部处理好后再归档。')}</p>${errorSlot()}<div class="form-actions"><button class="button primary" type="submit">${t('保存')}</button></div></form>`,
  );
  bindProjectOptions($('#project-form'));
  $('#project-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.updateProject(ledger.id, {
        ...Object.fromEntries(data),
        expectedVersion: ledger.projectVersion || 1,
      });
      await finishSave(t('账本设置已保存。'));
    }),
  );
}
export function endTrip() {
  const ledger = state.snapshot.ledger;
  openDialog(
    t('结束旅行并结算'),
    `<form id="trip-end-form"><p>${t('结束后仍可补记账单和还款。接下来将打开结算页，查看待结清的往来。')}</p>${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('结束旅行')}</button></div></form>`,
  );
  $('#trip-end-form').addEventListener('submit', (event) =>
    submitForm(event, async () => {
      await state.store.updateProject(ledger.id, {
        title: ledger.title,
        projectType: ledger.projectType,
        startDate: ledger.startDate,
        endDate: ledger.endDate || ledgerDate(),
        activityStatus: 'ended',
        tripCurrency: ledger.tripCurrency,
        expectedVersion: ledger.projectVersion || 1,
      });
      if (await finishSave(t('旅行已结束，来看看怎么结算吧。'))) {
        state.view = 'settlements';
        location.hash = state.view;
        render();
      }
    }),
  );
}
export function newLedger(type = 'general', options = {}) {
  if (!state.store) {
    showSignIn();
    return;
  }
  return openLedgerCreation(
    {
      store: state.store,
      getStore: () => state.store,
      openDialog,
      submitForm,
      projectFields,
      errorSlot,
      onCreated: async (id, projectType, { continueEntry, isCurrent }) => {
        state.view = projectType === 'personal' ? 'overview' : 'members';
        const loaded = await finishSave(t('账本已创建。'), id, isCurrent);
        if (continueEntry && loaded && isCurrent() && state.snapshot?.ledger.id === id)
          await newExpense();
      },
    },
    type,
    options,
  );
}
function personalStatement() {
  const groups = settlementGroups(activeExpenses()).filter(
    (g) => g.fromMemberId === mine()?.id || g.toMemberId === mine()?.id,
  );
  return [
    state.snapshot.ledger.title + ' · ' + t('我的结算单'),
    ...['pay', 'receive'].flatMap((direction) => {
      const rows = groups.filter((g) =>
        direction === 'pay' ? g.fromMemberId === mine()?.id : g.toMemberId === mine()?.id,
      );
      return [
        t(direction === 'pay' ? '我要付给谁' : '谁需要付给我'),
        ...rows.flatMap((g) => [
          `${memberName(g.fromMemberId)} → ${memberName(g.toMemberId)}: ${money(g.totalCents)}`,
          ...g.expenses.map((e) => `  ${e.date} · ${e.title} · ${money(e.remainingCents)}`),
        ]),
        rows.length ? '' : t('没有未结清的往来。'),
      ];
    }),
  ].join('\n');
}
export function shareDialog(personal = false) {
  const content = () =>
    personal ? personalStatement() : settlementText(state.snapshot, getLanguage());
  const text = content();
  openDialog(
    t('分享前，先看一眼'),
    `<p class="muted">${t('结算单包含本账本成员姓名和金额。确认分享范围后，再发给你的伙伴。')}</p><label class="sr-only" for="statement-text">${t('结算单内容')}</label><textarea class="statement" id="statement-text" readonly rows="13">${escape(text)}</textarea>${errorSlot()}<div class="form-actions"><button class="button secondary" id="download-statement">${t('下载文本')}</button><button class="button primary" id="copy-statement">${t('复制结算单')}</button></div>`,
  );
  if (!demo)
    mountStatementLinks(
      $('#statement-text').parentNode.querySelector('.form-actions'),
      state.snapshot.ledger.id,
      state.snapshot.members.filter(
        (member) => !member.departedAt && (owner() || member.uid === state.store.currentUser.uid),
      ),
      mine()?.id,
    );
  setDialogRefresh(() => {
    $('#statement-text').value = content();
  });
  $('#copy-statement').addEventListener('click', () =>
    copyText($('#statement-text').value, t('结算单已复制，可以粘贴到聊天中。')),
  );
  $('#download-statement').addEventListener('click', () => {
    const url = URL.createObjectURL(
      new Blob([$('#statement-text').value], { type: 'text/plain;charset=utf-8' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.snapshot.ledger.title.replace(/[\\/:*?"<>|]/g, '-')}${t('-结算单.txt')}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(t('结算单已下载。'));
  });
}
export function showArchivedLedgers() {
  const ledgers = state.ledgers.filter((row) => row.status === 'archived');
  openDialog(
    t('已归档账本'),
    ledgers.length
      ? `<div class="plan-list">${ledgers.map((row) => `<button class="button secondary full-width" data-ledger="${escape(row.id)}">${escape(row.title)} · ${escape(row.currency)}</button>`).join('')}</div>`
      : `<p class="muted">${t('还没有已归档账本。')}</p>`,
  );
}
export function changeLedgerStatus(status) {
  if (!state.snapshot || !owner()) return;
  const id = state.snapshot.ledger.id;
  const pending = activeExpenses().reduce((sum, e) => sum + outstanding(e), 0);
  const message =
    status === 'archived'
      ? t('归档后所有成员只能查看和导出，停止记账、收款和周期确认；创建者可随时恢复。') +
        (pending
          ? ` ${t('仍有 {amount} 待结清，归档不会清除欠款。', { amount: money(pending) })}`
          : '')
      : t('恢复后成员可以继续记账和收款，周期账单也会重新显示待确认期次。');
  confirmAction(
    status === 'archived' ? t('归档这个账本？') : t('恢复这个账本？'),
    message,
    status === 'archived' ? t('归档账本') : t('恢复账本'),
    () => state.store.setLedgerStatus(id, status),
    status === 'archived' ? t('账本已归档。') : t('账本已恢复。'),
  );
}
export function importDialog() {
  let payload = null;
  openDialog(
    t('导入账本'),
    `<form id="import-form"><label class="form-field"><span class="field-label">${t('选择完整 ZIP、JSON 账本或 CSV 表格')}</span><input class="form-input" type="file" name="file" accept=".zip,.json,.csv,text/csv" required></label><p class="form-hint">${t('含附件的账本请选择完整 ZIP。也可以导入 Splitwise 导出的 CSV，或包含日期、标题、金额、付款人、参与人列的表格。')}</p><div id="import-review"></div>${errorSlot()}<div class="form-actions"><button type="submit" class="button primary" disabled>${t('导入为新账本')}</button></div></form>`,
  );
  const form = $('#import-form'),
    submit = form.querySelector('[type="submit"]');
  let selection = 0;
  form.elements.file.addEventListener('change', async () => {
    const request = ++selection;
    payload = null;
    submit.disabled = true;
    $('#import-review').innerHTML = '';
    $('#form-error').hidden = true;
    try {
      const file = form.elements.file.files[0];
      if (!file) return;
      form.elements.file.disabled = true;
      $('#import-review').textContent = t('正在读取备份…');
      const csv =
        /\.csv$/i.test(file.name) || file.type === 'text/csv' ? await csvImportFile(file) : null;
      const preview = await uploadBackup(csv?.file || file);
      if (request !== selection || !form.isConnected) return;
      payload = { token: preview.token };
      const importMoney = (cents) => formatMoney(cents, preview.currency);
      $('#import-review').innerHTML =
        `<p>${t('{count}笔账单', { count: preview.expenseCount })} · ${t('{count}份附件', { count: preview.attachmentCount })} · ${escape(preview.currency)}</p><dl class="member-totals import-summary"><div><dt>${t('账目日期')}</dt><dd>${preview.from ? escape(preview.from) + ' – ' + escape(preview.to) : t('暂无账单')}</dd></div><div><dt>${t('有效支出')}</dt><dd>${importMoney(preview.totalCents)}</dd></div><div><dt>${t('未结清总额')}</dt><dd>${importMoney(preview.outstandingCents)}</dd></div></dl><details><summary>${t('核对成员余额')}</summary>${preview.members.map((m) => `<div class="settlement-line"><strong>${escape(m.name)}</strong><span>${t('待收')} ${importMoney(m.receivableCents)} · ${t('待付')} ${importMoney(m.payableCents)}</span></div>`).join('')}</details><label class="form-field"><span class="field-label">${t('账本名称')}</span><input class="form-input" name="title" value="${escape(preview.title)}" required maxlength="120"></label><label class="form-field"><span class="field-label">${t('哪位成员是你？')}</span><select class="form-select" name="memberId" required><option value="">${t('请选择')}</option>${preview.members.map((m) => `<option value="${escape(m.id)}">${escape(m.name)}</option>`).join('')}</select></label><p class="form-hint">${t('建立独立账本，保留原账目；其他成员需重新邀请认领，不会覆盖现有账本。')}</p>${csv ? csv.notes(escape) : ''}`;
      submit.disabled = false;
    } catch (error) {
      if (request === selection && form.isConnected) {
        $('#import-review').innerHTML = '';
        formError(errorMessage(error));
      }
    } finally {
      if (form.isConnected) form.elements.file.disabled = false;
    }
  });
  form.addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      if (!payload) return;
      const id = await apiRequest('/api/ledger-import/commit', {
        method: 'POST',
        body: { ...payload, title: data.get('title'), memberId: data.get('memberId') },
      });
      await finishSave(t('账本已导入。'), id);
    }),
  );
}
export function timeZoneDialog() {
  const current = state.snapshot.ledger.timeZone || 'Asia/Shanghai',
    local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = [
    ...new Set([
      current,
      local,
      'Asia/Shanghai',
      'Asia/Hong_Kong',
      'America/New_York',
      'America/Chicago',
      'America/Denver',
      'America/Los_Angeles',
      'Europe/London',
      'UTC',
    ]),
  ];
  openDialog(
    t('账本时区'),
    `<form id="timezone-form"><label class="form-field"><span class="field-label">${t('周期账单按此时区判断到期日期')}</span><select class="form-select" name="zone">${zones.map((zone) => `<option ${zone === current ? 'selected' : ''}>${escape(zone)}</option>`).join('')}</select></label><p class="form-hint">${t('修改不会改变已保存账单的日期。')}</p>${errorSlot()}<div class="form-actions"><button class="button primary" type="submit">${t('保存')}</button></div></form>`,
  );
  $('#timezone-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.setLedgerTimeZone(state.snapshot.ledger.id, data.get('zone'));
      await finishSave(t('账本时区已更新。'));
    }),
  );
}
// Only a ledger no other account uses can be deleted; shared ones are archived.
const soleAccount = () =>
  state.snapshot.members.every((m) => !m.uid || m.departedAt || m.uid === mine()?.uid);
export function deleteLedger() {
  if (!state.snapshot || !owner() || state.store.mode !== 'api') return;
  const { id, title } = state.snapshot.ledger,
    pending = activeExpenses().reduce((sum, e) => sum + outstanding(e), 0);
  openDialog(
    t('删除这个账本？'),
    `<form id="ledger-delete-form"><p>${t('将永久删除「{title}」里的 {count} 笔账单，以及还款记录、附件和成员。', { title: escape(title), count: state.snapshot.expenses.length })}</p>${pending ? `<p>${t('仍有 {amount} 待结清，删除后就查不到了。', { amount: money(pending) })}</p>` : ''}<p class="form-hint">${t('建议先在账本选项里下载完整账本。只是暂时不用的话，可以改为归档。')}</p><label class="checkbox-field"><input type="checkbox" name="confirm" required> <span>${t('我知道删除后无法恢复')}</span></label>${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('取消')}</button><button class="button danger" type="submit">${t('永久删除')}</button></div></form>`,
  );
  $('#ledger-delete-form').addEventListener('submit', (event) =>
    submitForm(event, async () => {
      await apiRequest(`/api/ledgers/${encodeURIComponent(id)}/delete`, {
        method: 'POST',
        body: { confirm: true },
      });
      forgetLedger(id);
      state.view = 'overview';
      await finishSave(t('账本已删除。'));
    }),
  );
}
export function ledgerOptions() {
  if (!state.snapshot) return;
  const store = state.store,
    id = state.snapshot.ledger.id,
    title = state.snapshot.ledger.title;
  openDialog(
    t('账本选项'),
    `<h3>${escape(title)}</h3>${owner() && !archived() ? `<button class="button secondary" data-action="project-settings">${t('项目与账本设置')}</button>` : ''}${!demo ? `<button class="button secondary" data-action="import-ledger">${t('导入账本')}</button>` : ''}${owner() && !archived() ? `<button class="button secondary" data-action="ledger-timezone">${t('账本时区')} · ${escape(state.snapshot.ledger.timeZone || 'Asia/Shanghai')}</button>` : ''}<div class="ledger-tools"><h4>${t('导出账本')}</h4>${store.mode === 'api' ? `<p class="form-hint">${t('完整账本包含明细、分摊、还款、操作历史及当前和历史附件。')}</p><button class="button primary" data-export-format="zip">${t('下载完整账本 ZIP')}</button>` : ''}<button class="button secondary" data-export-format="csv">${t('下载账单明细 CSV')}</button><button class="button secondary" data-export-format="json">${t('下载账本数据 JSON（不含附件文件）')}</button></div>${errorSlot()}${owner() ? `<div class="ledger-tools"><h4>${t('账本状态')}</h4><button class="button secondary" data-action="${archived() ? 'restore-ledger' : 'archive-ledger'}">${archived() ? t('恢复账本') : t('归档账本')}</button>${store.mode !== 'api' ? '' : soleAccount() ? `<button class="button secondary danger-link" data-action="delete-ledger">${t('删除账本')}</button>` : `<p class="form-hint">${t('还有其他账号在用这个账本，只能归档，不能删除。')}</p>`}</div>` : ''}<button class="text-link" data-action="archived-ledgers">${t('查看已归档账本')}</button>`,
  );
  $('#dialog-content')
    .querySelectorAll('[data-export-format]')
    .forEach((button) =>
      button.addEventListener('click', async () => {
        const label = button.textContent;
        button.disabled = true;
        button.textContent = t('正在准备导出…');
        try {
          let blob, fileName;
          if (button.dataset.exportFormat === 'zip') {
            const response = await apiFetch(`/api/ledgers/${encodeURIComponent(id)}/export`, {
              cache: 'no-store',
            });
            if (!response.ok) {
              const result = await response.json();
              throw new Error(result.error?.message || t('导出失败，请重试。'));
            }
            blob = await response.blob();
            fileName = exportFileName(title) + '.zip';
          } else {
            const bundle = ledgerExport(await store.loadLedger(id)),
              isCsv = button.dataset.exportFormat === 'csv';
            blob = new Blob([bundle.tables[isCsv ? 'expenses.csv' : 'ledger.json']], {
              type: isCsv ? 'text/csv;charset=utf-8' : 'application/json',
            });
            fileName = exportFileName(title) + (isCsv ? '.csv' : '.json');
          }
          if (state.store !== store) return;
          downloadBlob(blob, fileName);
        } catch (error) {
          formError(errorMessage(error));
        } finally {
          button.disabled = false;
          button.textContent = label;
        }
      }),
    );
}
