import './login-i18n.mjs';
import { t, translateError, translatePage } from './i18n.mjs';
import { apiRequest, currentSession } from './api-store.mjs';
import { registerServiceWorker, clearPrivateCache } from './pwa.mjs';
registerServiceWorker();
const form = document.querySelector('#emailLoginForm'),
  submit = document.querySelector('#loginButton'),
  toggle = document.querySelector('#signupButton'),
  error = document.querySelector('#login-error'),
  nameField = document.querySelector('#signup-name');
let registering = false,
  busy = false,
  recovering = false,
  mailEnabled = false,
  pendingRecovery = null;
// One-time links from emails: ?verify-email=… and ?reset-password=…
const linkParams = new URLSearchParams(location.search);
let resetToken = linkParams.get('reset-password');
const verifyToken = linkParams.get('verify-email');
if (resetToken || verifyToken) {
  linkParams.delete('reset-password');
  linkParams.delete('verify-email');
  const rest = linkParams.toString();
  history.replaceState(null, '', location.pathname + (rest ? '?' + rest : ''));
}
const recoveryToggle = document.querySelector('#recoverButton');
const recoveryLabel = document.createElement('label');
recoveryLabel.className = 'form-field';
recoveryLabel.hidden = true;
recoveryLabel.innerHTML =
  '<span class="field-label" data-i18n="恢复码">恢复码</span><input class="form-input" name="code" autocomplete="off" spellcheck="false" maxlength="32"><small class="form-hint" data-i18n="输入注册时或账号设置中保存的一次性恢复码。">输入注册时或账号设置中保存的一次性恢复码。</small>';
form.insertBefore(recoveryLabel, error);
const emailReset = document.createElement('button');
emailReset.type = 'button';
emailReset.className = 'button secondary full-width';
emailReset.hidden = true;
emailReset.dataset.i18n = '发送重设密码邮件';
emailReset.textContent = '发送重设密码邮件';
form.append(emailReset);
const notice = (message) => {
  error.textContent = t(message);
  error.hidden = false;
};
emailReset.addEventListener('click', async () => {
  if (busy) return;
  if (!form.elements.email.reportValidity()) return;
  busy = true;
  render();
  try {
    await apiRequest('/api/auth/reset-request', {
      method: 'POST',
      body: { email: form.elements.email.value },
    });
    notice('如果这个邮箱已注册，你会收到一封重设密码的邮件。链接 1 小时内有效。');
  } catch (problem) {
    error.textContent = translateError(problem);
    error.hidden = false;
  } finally {
    busy = false;
    render();
  }
});
const recoverySaved = document.createElement('section');
recoverySaved.hidden = true;
recoverySaved.innerHTML =
  '<label class="form-field"><span class="field-label" data-i18n="恢复码">恢复码</span><input class="form-input" readonly></label><button class="button primary full-width" type="button" data-i18n="已保存，进入账本">已保存，进入账本</button>';
form.parentNode.append(recoverySaved);
recoverySaved
  .querySelector('button')
  .addEventListener('click', () => location.replace(destination()));
function destination() {
  const raw = new URLSearchParams(location.search).get('next');
  try {
    const url = new URL(raw || '/app.html', location.origin);
    if (url.origin === location.origin && url.pathname === '/app.html')
      return url.pathname + url.search + url.hash;
  } catch {}
  return '/app.html';
}
function render() {
  if (pendingRecovery) {
    form.hidden = true;
    toggle.hidden = true;
    recoveryToggle.hidden = true;
    recoverySaved.hidden = false;
    recoverySaved.querySelector('input').value = pendingRecovery;
    const heading = document.querySelector('.login-form h2'),
      subtitle = document.querySelector('.login-form > p');
    heading.dataset.i18n = '保存恢复码';
    heading.textContent = t('保存恢复码');
    subtitle.dataset.i18n =
      '恢复码只显示这一次。请保存在密码管理器或其他安全位置，不要分享给他人。';
    subtitle.textContent = t(subtitle.dataset.i18n);
    translatePage();
    return;
  }
  const emailField = form.elements.email.closest('label');
  emailField.hidden = Boolean(resetToken);
  form.elements.email.required = !resetToken;
  emailReset.hidden = !(recovering && mailEnabled) || Boolean(resetToken);
  emailReset.disabled = busy;
  nameField.hidden = !registering;
  form.elements.displayName.required = registering;
  const passwordLabel = form.elements.password.closest('label').querySelector('.field-label');
  passwordLabel.dataset.i18n = recovering ? '新密码' : '密码';
  form.elements.password.autocomplete = registering ? 'new-password' : 'current-password';
  submit.dataset.i18n = busy
    ? registering
      ? '正在创建账号…'
      : '正在登录…'
    : registering
      ? '创建账号'
      : '登录并继续';
  submit.textContent = t(submit.dataset.i18n);
  const heading = document.querySelector('.login-form h2');
  heading.dataset.i18n = registering ? '创建账号' : '欢迎回来';
  heading.textContent = t(heading.dataset.i18n);
  const subtitle = document.querySelector('.login-form > p');
  subtitle.dataset.i18n = registering
    ? '创建账号，开始你们共同的账本。'
    : '登录后，继续你们共同的账本。';
  subtitle.textContent = t(subtitle.dataset.i18n);
  toggle.dataset.i18n = registering ? '已有账号？登录' : '注册新账号';
  toggle.textContent = t(toggle.dataset.i18n);
  submit.disabled = busy;
  toggle.disabled = busy;
  recoveryLabel.hidden = !recovering;
  form.elements.code.required = recovering;
  recoveryToggle.disabled = busy;
  recoveryToggle.textContent = t(recovering ? '返回登录' : '忘记密码？');
  recoveryToggle.dataset.i18n = recovering ? '返回登录' : '忘记密码？';
  if (recovering) {
    heading.textContent = t('重设密码');
    heading.dataset.i18n = '重设密码';
    subtitle.textContent = t('使用恢复码验证身份，并设置新密码。');
    subtitle.dataset.i18n = '使用恢复码验证身份，并设置新密码。';
    submit.textContent = t('保存新密码');
    submit.dataset.i18n = '保存新密码';
    form.elements.password.autocomplete = 'new-password';
  }
  if (resetToken) {
    toggle.hidden = true;
    recoveryToggle.hidden = true;
    recoveryLabel.hidden = true;
    form.elements.code.required = false;
    passwordLabel.dataset.i18n = '新密码';
    heading.dataset.i18n = '重设密码';
    subtitle.dataset.i18n = '为你的账号设置一个新密码。';
    submit.dataset.i18n = busy ? '正在保存…' : '保存新密码';
    form.elements.password.autocomplete = 'new-password';
    for (const node of [heading, subtitle, submit]) node.textContent = t(node.dataset.i18n);
  } else {
    toggle.hidden = false;
    recoveryToggle.hidden = false;
  }
  translatePage();
}
toggle.addEventListener('click', () => {
  recovering = false;
  registering = !registering;
  error.hidden = true;
  render();
});
recoveryToggle.addEventListener('click', () => {
  recovering = !recovering;
  registering = false;
  form.elements.password.value = '';
  error.hidden = true;
  render();
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  render();
  error.hidden = true;
  const data = new FormData(form),
    body = { email: data.get('email'), password: data.get('password') };
  if (registering) body.displayName = data.get('displayName');
  try {
    if (resetToken) {
      await apiRequest('/api/auth/reset-password', {
        method: 'POST',
        body: { token: resetToken, password: data.get('password') },
      });
      resetToken = null;
      form.elements.password.value = '';
      notice('密码已更新，请使用新密码登录。');
      return;
    }
    if (recovering) {
      await apiRequest('/api/auth/recover', {
        method: 'POST',
        body: { ...body, code: data.get('code').trim() },
      });
      recovering = false;
      form.elements.password.value = '';
      form.elements.code.value = '';
      error.textContent = t('密码已更新，请使用新密码登录。');
      error.hidden = false;
    } else {
      // A new sign-in never shows another account's offline copy.
      await clearPrivateCache();
      const result = await apiRequest(`/api/auth/${registering ? 'register' : 'login'}`, {
        method: 'POST',
        body,
      });
      if (registering && result.recoveryCode) {
        pendingRecovery = result.recoveryCode;
        form.elements.password.value = '';
      } else location.replace(destination());
    }
  } catch (problem) {
    error.textContent = translateError(problem);
    error.hidden = false;
  } finally {
    busy = false;
    render();
  }
});
document.addEventListener('languagechange', render);
render();
try {
  mailEnabled = Boolean((await apiRequest('/api/auth/config')).mail);
  render();
} catch {}
let verified = false;
if (verifyToken) {
  try {
    await apiRequest('/api/auth/verify-email', { method: 'POST', body: { token: verifyToken } });
    verified = true;
    notice('邮箱已验证。');
  } catch (problem) {
    error.textContent = translateError(problem);
    error.hidden = false;
  }
}
if (!resetToken)
  try {
    const { user } = await currentSession();
    if (user) setTimeout(() => location.replace(destination()), verified ? 1500 : 0);
  } catch (problem) {
    error.textContent = translateError(problem);
    error.hidden = false;
  }
