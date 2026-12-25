// Account settings dialogs: name, password, sign-out everywhere, email
// verification, data export and account deletion. app.mjs supplies the shared
// dialog and form helpers so this module holds no page state of its own.
import { codeInput, resendButton } from './email-code.mjs';
import { getLanguage, translateError } from './i18n.mjs';

export function createAccountSettings({
  openDialog,
  submitForm,
  errorSlot,
  toast,
  t,
  escape,
  apiRequest,
  currentUser,
  onProfile,
  onSignedOut,
}) {
  const field = (label, input) =>
    `<label class="form-field"><span class="field-label">${t(label)}</span>${input}</label>`;
  const actions = (label, extra = '') =>
    `${errorSlot()}<div class="form-actions">${extra}<button type="submit" class="button primary">${t(label)}</button></div>`;
  let mail = null;
  async function mailEnabled() {
    if (mail === null)
      try {
        mail = Boolean((await apiRequest('/api/auth/config')).mail);
      } catch {
        return false;
      }
    return mail;
  }

  function profile() {
    openDialog(
      t('修改称呼'),
      `<form id="account-profile-form">${field('你的称呼', `<input class="form-input" name="displayName" maxlength="40" autocomplete="nickname" required value="${escape(currentUser().displayName || '')}">`)}<label class="checkbox-field"><input type="checkbox" name="syncLedgers" checked> <span>${t('同时更新我在现有账本里的名字')}</span></label><p class="form-hint">${t('同一账本的伙伴会看到新名字。已归档的账本保持原样；不勾选则只用于之后创建或加入的账本。')}</p>${actions('保存')}</form>`,
    );
    document.querySelector('#account-profile-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        const { user, updatedLedgers } = await apiRequest('/api/account/profile', {
          method: 'POST',
          body: {
            displayName: data.get('displayName'),
            syncLedgers: data.get('syncLedgers') === 'on',
          },
        });
        openDialog(
          t('修改称呼'),
          `<p>${t('称呼已更新。')}${updatedLedgers ? ` ${t('已同步到 {count} 个账本。', { count: updatedLedgers })}` : ''}</p>`,
        );
        await onProfile(user, updatedLedgers);
      }),
    );
  }

  function password() {
    openDialog(
      t('修改密码'),
      `<form id="account-password-form">${field('当前密码', '<input class="form-input" name="currentPassword" type="password" autocomplete="current-password" required>')}${field('新密码', '<input class="form-input" name="newPassword" type="password" minlength="10" maxlength="128" autocomplete="new-password" required>')}<p class="form-hint">${t('修改后，其他设备需要重新登录。')}</p>${actions('保存新密码')}</form>`,
    );
    document.querySelector('#account-password-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        await apiRequest('/api/account/password', {
          method: 'POST',
          body: {
            currentPassword: data.get('currentPassword'),
            newPassword: data.get('newPassword'),
          },
        });
        openDialog(t('修改密码'), `<p>${t('密码已更新，其他设备已退出登录。')}</p>`);
      }),
    );
  }

  function signOutEverywhere() {
    openDialog(
      t('退出所有设备'),
      `<form id="account-signout-all-form"><p>${t('包括这台设备在内，所有已登录的设备都会退出。')}</p>${actions('退出所有设备')}</form>`,
    );
    document.querySelector('#account-signout-all-form').addEventListener('submit', (event) =>
      submitForm(event, async () => {
        await apiRequest('/api/account/sign-out-everywhere', { method: 'POST', body: {} });
        onSignedOut();
      }),
    );
  }

  async function verifyEmail() {
    if (!(await mailEnabled())) return;
    openDialog(
      t('验证邮箱'),
      `<form id="account-verify-form"><p>${t('我们会给 {email} 发一封带 6 位验证码的邮件，10 分钟内有效。没收到请查看垃圾邮件。', { email: escape(currentUser().email || '') })}</p><button class="button secondary full-width" type="button" id="account-verify-send"></button>${field('邮箱验证码', codeInput())}${actions('验证邮箱')}</form>`,
    );
    const form = document.querySelector('#account-verify-form'),
      button = form.querySelector('#account-verify-send'),
      send = resendButton(button);
    button.addEventListener('click', async () => {
      const slot = form.querySelector('.form-error');
      slot.hidden = true;
      send.setBusy(true);
      try {
        await apiRequest('/api/account/verification-email', {
          method: 'POST',
          body: { language: getLanguage() },
        });
        send.started();
        form.elements.code.focus();
      } catch (error) {
        slot.textContent = translateError(error);
        slot.hidden = false;
      } finally {
        send.setBusy(false);
      }
    });
    form.addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        await apiRequest('/api/account/verify-email', {
          method: 'POST',
          body: { code: data.get('code') },
        });
        currentUser().emailVerified = true;
        openDialog(t('验证邮箱'), `<p>${t('邮箱已验证。')}</p>`);
      }),
    );
  }

  async function exportData() {
    try {
      const data = await apiRequest('/api/account/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const link = Object.assign(document.createElement('a'), {
        href: URL.createObjectURL(blob),
        download: `bill-splitter-account-${new Date().toISOString().slice(0, 10)}.json`,
      });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (error) {
      toast(error.message ? t(error.message) : t('导出失败，请重试。'));
    }
  }

  async function deleteAccount() {
    let plan;
    try {
      plan = await apiRequest('/api/account/deletion-plan');
    } catch (error) {
      toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      return;
    }
    const list = (items) => `<ul>${items.map((l) => `<li>${escape(l.title)}</li>`).join('')}</ul>`;
    if (plan.blocked.length) {
      openDialog(
        t('注销账号'),
        plan.blocked
          .map(
            (item) =>
              `<p>${escape(item.title)} · ${t(
                item.reason === 'departed_balance'
                  ? '请先结清已退出成员的往来，再注销账号。'
                  : '请先把你管理的共同账本移交给其他成员，再注销账号。',
              )}</p>`,
          )
          .join(''),
      );
      return;
    }
    const parts = [
      `<p><strong>${t('注销后无法恢复。')}</strong> ${t('建议先导出你需要的账本。')}</p>`,
    ];
    if (plan.remove.length)
      parts.push(`<p>${t('这些账本只有你在用，会被永久删除：')}</p>${list(plan.remove)}`);
    if (plan.leave.length)
      parts.push(
        `<p>${t('你会退出这些账本。其他成员仍能看到历史记录，你的名字会显示为成员原来的名字：')}</p>${list(plan.leave)}`,
      );
    openDialog(
      t('注销账号'),
      `<form id="account-delete-form">${parts.join('')}${field('当前密码', '<input class="form-input" name="password" type="password" autocomplete="current-password" required>')}<label class="checkbox-field"><input type="checkbox" name="confirm" required> ${t('我了解注销后无法恢复')}</label>${errorSlot()}<div class="form-actions"><button type="submit" class="button danger">${t('永久注销账号')}</button></div></form>`,
    );
    document.querySelector('#account-delete-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        await apiRequest('/api/account/delete', {
          method: 'POST',
          body: { password: data.get('password'), confirm: data.get('confirm') === 'on' },
        });
        onSignedOut();
      }),
    );
  }

  return {
    profile,
    password,
    signOutEverywhere,
    verifyEmail,
    exportData,
    deleteAccount,
    mailEnabled,
  };
}
