// Account dialog and the account-level features (settings, payment codes,
// reminders, smart entry) wired to the shared app helpers.
import { signOut, apiRequest } from './api-store.mjs';
import { createPaymentCodes } from './payment-codes.mjs';
import { createReminderSettings } from './reminder-settings.mjs';
import { createSmartEntry, expenseOptions } from './smart-entry.mjs';
import { createAccountSettings } from './account-settings.mjs';
import { t, getLanguage } from './i18n.mjs';
import { randomId } from './random-id.mjs';
import {
  $,
  escape,
  demo,
  state,
  memberName,
  ledgerDate,
  toast,
  errorMessage,
} from './app-state.mjs';
import {
  autoSync,
  bumpDataGeneration,
  showSignIn,
  clearSession,
  loadData,
  openDialog,
  formError,
  errorSlot,
  submitForm,
  copyText,
} from './app-shell.mjs';
import { newExpense } from './expense-dialogs.mjs';

export function recoveryCodeDialog() {
  openDialog(
    t('设置恢复码'),
    `<p>${t('忘记密码时，可用恢复码找回账号。生成新码会使旧码失效。')}</p><form id="recovery-code-form"><label class="form-field"><span class="field-label">${t('当前密码')}</span><input class="form-input" name="password" type="password" autocomplete="current-password" required></label>${errorSlot()}<div class="form-actions"><button type="submit" class="button primary">${t('生成恢复码')}</button></div></form>`,
  );
  $('#recovery-code-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      const { code } = await apiRequest('/api/auth/recovery-code', {
        method: 'POST',
        body: { password: data.get('password') },
      });
      openDialog(
        t('保存恢复码'),
        `<p>${t('恢复码只显示这一次。请保存在密码管理器或其他安全位置，不要分享给他人。')}</p><label class="form-field"><span class="field-label">${t('恢复码')}</span><input class="form-input" id="recovery-code-value" readonly value="${escape(code)}"></label>${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" id="copy-recovery-code">${t('复制恢复码')}</button><button class="button primary" data-action="close-dialog">${t('已保存')}</button></div>`,
      );
      $('#copy-recovery-code').addEventListener('click', () => copyText(code, t('恢复码已复制。')));
    }),
  );
}
export const accountSettings = createAccountSettings({
  openDialog: (title, body) => openDialog(title, body),
  submitForm,
  errorSlot,
  toast: (message) => toast(message),
  t: (...args) => t(...args),
  escape,
  apiRequest: (...args) => apiRequest(...args),
  currentUser: () => state.store?.currentUser || {},
  async onProfile(user, updatedLedgers) {
    Object.assign(state.store.currentUser, { displayName: user.displayName });
    $('#account-name').textContent = user.displayName;
    $('.avatar-self').textContent = Array.from(user.displayName)[0];
    // The name is already saved; the next sync also picks it up if this refresh fails.
    if (updatedLedgers) await loadData().catch(() => {});
  },
  onSignedOut() {
    bumpDataGeneration();
    autoSync?.stop();
    clearSession();
    location.href = 'index.html';
  },
});
export const paymentCodes = createPaymentCodes({
  apiRequest: (...args) => apiRequest(...args),
  openDialog: (title, body) => openDialog(title, body),
  submitForm,
  errorSlot,
  toast: (message) => toast(message),
  t: (...args) => t(...args),
  escape,
  memberName: (id) => memberName(id),
});
export const smartEntry = createSmartEntry({
  apiRequest: (...args) => apiRequest(...args),
  openDialog: (title, body) => openDialog(title, body),
  submitForm,
  errorSlot,
  toast: (message) => toast(message),
  t: (...args) => t(...args),
  local: () => demo || state.store?.mode !== 'api',
  snapshot: () => state.snapshot,
  uid: () => state.store.currentUser.uid,
  today: () => ledgerDate(),
  onDraft: (draft, files) =>
    newExpense(expenseOptions(draft, randomId(), state.snapshot.ledger.currency), null, { files }),
});
export const reminderSettings = createReminderSettings({
  apiRequest: (...args) => apiRequest(...args),
  openDialog: (title, body) => openDialog(title, body),
  submitForm,
  errorSlot,
  toast: (message) => toast(message),
  t: (...args) => t(...args),
  escape,
  language: () => getLanguage(),
});
export async function accountDialog() {
  if (!state.store) {
    showSignIn();
    return;
  }
  const user = state.store.currentUser;
  const account = demo
    ? t('体验数据仅保存在此浏览器，登录后不会自动导入。')
    : t('已登录：{account}', {
        account: escape(user.email || user.displayName || t('我的账号')),
      }) +
      (user.email
        ? `<span class="account-status">${t(user.emailVerified ? '已验证' : '未验证')}</span>`
        : '');
  const settings = demo
    ? ''
    : `<div class="account-actions"><button class="button secondary" data-action="account-profile">${t('修改称呼')}</button><button class="button secondary" data-action="account-password">${t('修改密码')}</button><button class="button secondary" data-action="account-payment-codes">${t('我的收款码')}</button><button class="button secondary" data-action="account-reminders">${t('提醒设置')}</button><button class="button secondary" data-action="recovery-code">${t('设置恢复码')}</button>${user.emailVerified ? '' : `<button class="button secondary" data-action="account-verify" hidden>${t('验证邮箱')}</button>`}<button class="button secondary" data-action="account-export">${t('导出我的数据')}</button><button class="button secondary" data-action="account-signout-all">${t('退出所有设备')}</button><button class="button secondary" data-action="account-delete">${t('注销账号')}</button></div>`;
  openDialog(
    t('我的账号'),
    `<p>${account}</p>${settings}<div class="form-actions">${demo ? `<a class="button primary" href="index.html">${t('登录建账')}</a>` : `<button class="button secondary" data-action="departed-statements">${t('已退出账本的结算')}</button><button class="button primary" id="sign-out">${t('退出登录')}</button>`}</div>`,
  );
  $('#sign-out')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    bumpDataGeneration();
    autoSync?.stop();
    try {
      await reminderSettings.forgetDevice();
      await signOut();
      clearSession();
      location.href = 'index.html';
    } catch (error) {
      autoSync?.start();
      formError(errorMessage(error));
      button.disabled = false;
    }
  });
  const verify = $('[data-action="account-verify"]');
  if (verify && (await accountSettings.mailEnabled())) verify.hidden = false;
}
