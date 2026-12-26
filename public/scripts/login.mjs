import './login-i18n.mjs';
import { t, getLanguage, translateError, translatePage } from './i18n.mjs';
import { apiRequest, currentSession } from './api-store.mjs';
import { codeInput, resendButton } from './email-code.mjs';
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
  byEmail = false,
  pendingRecovery = null;
const passwordHint = document.querySelector('#password-hint'),
  showPassword = document.querySelector('#showPassword');
showPassword.addEventListener('click', () => {
  const visible = form.elements.password.type === 'password';
  form.elements.password.type = visible ? 'text' : 'password';
  render();
});
// Arriving from an invitation: say whose it is, and start on sign-up if asked to.
let invite = null;
const recoveryToggle = document.querySelector('#recoverButton');
const recoveryLabel = document.createElement('label');
recoveryLabel.className = 'form-field';
recoveryLabel.hidden = true;
recoveryLabel.innerHTML =
  '<span class="field-label" data-i18n="恢复码">恢复码</span><input class="form-input" name="code" autocomplete="off" spellcheck="false" maxlength="32"><small class="form-hint" data-i18n="输入注册时或账号设置中保存的一次性恢复码。">输入注册时或账号设置中保存的一次性恢复码。</small>';
form.insertBefore(recoveryLabel, error);
// Email reset: send a 6-digit code, then enter it above the new password.
const emailCode = document.createElement('div');
emailCode.hidden = true;
emailCode.innerHTML = `<button class="button secondary full-width" type="button" id="sendResetCode"></button><label class="form-field"><span class="field-label" data-i18n="邮箱验证码">邮箱验证码</span>${codeInput('emailCode')}</label>`;
form.insertBefore(emailCode, form.elements.password.closest('label'));
const sendReset = resendButton(emailCode.querySelector('button'));
const methodToggle = document.createElement('button');
methodToggle.type = 'button';
methodToggle.id = 'recoveryMethodButton';
methodToggle.className = 'button quiet full-width';
methodToggle.hidden = true;
form.append(methodToggle);
const notice = (message) => {
  error.textContent = t(message);
  error.classList.add('form-notice');
  error.hidden = false;
};
const fail = (problem) => {
  error.textContent = translateError(problem);
  error.classList.remove('form-notice');
  error.hidden = false;
};
emailCode.querySelector('button').addEventListener('click', async () => {
  if (busy || !form.elements.email.reportValidity()) return;
  busy = true;
  error.hidden = true;
  render();
  try {
    await apiRequest('/api/auth/reset-request', {
      method: 'POST',
      body: { email: form.elements.email.value, language: getLanguage() },
    });
    sendReset.started();
    notice('如果这个邮箱已注册，验证码会在几分钟内送达，10 分钟内有效。没收到请查看垃圾邮件。');
    form.elements.emailCode.focus();
  } catch (problem) {
    fail(problem);
  } finally {
    busy = false;
    render();
  }
});
// A code belongs to one address, so another address may request its own at once.
form.elements.email.addEventListener('input', () => sendReset.reset());
methodToggle.addEventListener('click', () => {
  byEmail = !byEmail;
  error.hidden = true;
  render();
});
const recoverySaved = document.createElement('section');
recoverySaved.hidden = true;
recoverySaved.innerHTML =
  '<label class="form-field"><span class="field-label" data-i18n="恢复码">恢复码</span><input class="form-input" readonly></label><p class="form-hint" role="status" id="copy-status"></p><button class="button secondary full-width" type="button" id="copyRecoveryCode" data-i18n="复制恢复码">复制恢复码</button><button class="button primary full-width" type="button" id="recoverySavedButton" data-i18n="已保存，进入账本">已保存，进入账本</button>';
form.parentNode.append(recoverySaved);
recoverySaved.querySelector('#copyRecoveryCode').addEventListener('click', async () => {
  const status = recoverySaved.querySelector('#copy-status'),
    input = recoverySaved.querySelector('input');
  try {
    await navigator.clipboard.writeText(pendingRecovery);
    status.dataset.i18n = '恢复码已复制。';
  } catch {
    input.focus();
    input.select();
    status.dataset.i18n = '浏览器未允许复制，请选中文本手动复制。';
  }
  status.textContent = t(status.dataset.i18n);
});
recoverySaved.querySelector('#recoverySavedButton').addEventListener('click', () => {
  if (!mailEnabled) return location.replace(destination());
  verifying = true;
  render();
  sendVerification();
});
// Optional last step of registration. The account already works without it, so an
// email that never arrives cannot lock anyone out.
let verifying = false;
const verifyForm = document.createElement('form');
verifyForm.id = 'verifyEmailForm';
verifyForm.hidden = true;
verifyForm.innerHTML = `<label class="form-field"><span class="field-label" data-i18n="邮箱验证码">邮箱验证码</span>${codeInput()}</label><p class="form-error" role="alert" hidden></p><button class="button primary full-width" type="submit" data-i18n="验证并继续">验证并继续</button><button class="button secondary full-width" type="button" id="resendVerifyCode"></button><button class="button quiet full-width" type="button" id="skipVerify" data-i18n="以后再说">以后再说</button>`;
form.parentNode.append(verifyForm);
const verifyError = verifyForm.querySelector('.form-error'),
  resendVerify = resendButton(verifyForm.querySelector('#resendVerifyCode'));
const verifyFailed = (problem) => {
  verifyError.textContent = translateError(problem);
  verifyError.hidden = false;
};
async function sendVerification() {
  verifyError.hidden = true;
  resendVerify.setBusy(true);
  try {
    await apiRequest('/api/account/verification-email', {
      method: 'POST',
      body: { language: getLanguage() },
    });
    resendVerify.started();
  } catch (problem) {
    verifyFailed(problem);
  } finally {
    resendVerify.setBusy(false);
  }
}
verifyForm.querySelector('#resendVerifyCode').addEventListener('click', sendVerification);
verifyForm
  .querySelector('#skipVerify')
  .addEventListener('click', () => location.replace(destination()));
verifyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = verifyForm.querySelector('[type=submit]');
  if (button.disabled) return;
  button.disabled = true;
  verifyError.hidden = true;
  try {
    await apiRequest('/api/account/verify-email', {
      method: 'POST',
      body: { code: verifyForm.elements.code.value },
    });
    location.replace(destination());
  } catch (problem) {
    verifyFailed(problem);
    button.disabled = false;
  }
});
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
  document.querySelector('.login-demo').hidden = Boolean(
    inviteToken || recovering || pendingRecovery,
  );
  if (pendingRecovery) {
    form.hidden = true;
    toggle.hidden = true;
    recoveryToggle.hidden = true;
    recoverySaved.hidden = verifying;
    recoverySaved.querySelector('#recoverySavedButton').dataset.i18n =
      mailEnabled || inviteToken ? '已保存，下一步' : '已保存，进入账本';
    verifyForm.hidden = !verifying;
    recoverySaved.querySelector('input').value = pendingRecovery;
    const heading = document.querySelector('.login-form h2'),
      subtitle = document.querySelector('.login-form > p');
    heading.dataset.i18n = verifying ? '验证邮箱' : '保存恢复码';
    subtitle.dataset.i18n = verifying
      ? '输入注册邮箱收到的 6 位验证码。没收到？请查看垃圾邮件。'
      : '恢复码只显示这一次。请保存在密码管理器或其他安全位置，不要分享给他人。';
    translatePage();
    return;
  }
  const useEmail = recovering && mailEnabled && byEmail;
  nameField.hidden = !registering;
  form.elements.displayName.required = registering;
  const passwordLabel = form.elements.password.closest('label').querySelector('.field-label');
  passwordLabel.dataset.i18n = recovering ? '新密码' : '密码';
  passwordHint.hidden = !registering && !recovering;
  const shown = form.elements.password.type === 'text';
  showPassword.dataset.i18n = shown ? '隐藏密码' : '显示密码';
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
  if (invite && !recovering) {
    delete subtitle.dataset.i18n;
    subtitle.textContent = t('{inviter} 邀请你以「{member}」的身份加入账本「{ledger}」。', {
      inviter: invite.inviterName || t('账本管理员'),
      member: invite.memberName,
      ledger: invite.ledgerTitle,
    });
  }
  toggle.dataset.i18n = registering ? '已有账号？登录' : '注册新账号';
  toggle.textContent = t(toggle.dataset.i18n);
  submit.disabled = busy;
  toggle.disabled = busy;
  recoveryLabel.hidden = !recovering || useEmail;
  form.elements.code.required = recovering && !useEmail;
  emailCode.hidden = !useEmail;
  form.elements.emailCode.required = useEmail;
  // A hidden field is still validated unless it is disabled.
  form.elements.emailCode.disabled = !useEmail;
  sendReset.setBusy(busy);
  methodToggle.hidden = !(recovering && mailEnabled);
  methodToggle.disabled = busy;
  methodToggle.dataset.i18n = useEmail ? '改用恢复码' : '改用邮箱验证码';
  recoveryToggle.disabled = busy;
  recoveryToggle.textContent = t(recovering ? '返回登录' : '忘记密码？');
  recoveryToggle.dataset.i18n = recovering ? '返回登录' : '忘记密码？';
  if (recovering) {
    heading.dataset.i18n = '重设密码';
    subtitle.dataset.i18n = useEmail
      ? '用注册邮箱收取验证码，并设置新密码。'
      : '使用恢复码验证身份，并设置新密码。';
    submit.dataset.i18n = busy ? '正在保存…' : '保存新密码';
    form.elements.password.autocomplete = 'new-password';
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
  byEmail = mailEnabled;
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
    if (recovering && mailEnabled && byEmail) {
      await apiRequest('/api/auth/reset-password', {
        method: 'POST',
        body: { ...body, code: data.get('emailCode') },
      });
      recovering = false;
      form.elements.password.value = '';
      form.elements.emailCode.value = '';
      sendReset.reset();
      notice('密码已更新，请使用新密码登录。原来的恢复码已失效，登录后可在账号设置里重新生成。');
    } else if (recovering) {
      await apiRequest('/api/auth/recover', {
        method: 'POST',
        body: { ...body, code: data.get('code').trim() },
      });
      recovering = false;
      form.elements.password.value = '';
      form.elements.code.value = '';
      notice('密码已更新，请使用新密码登录。');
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
    fail(problem);
  } finally {
    busy = false;
    render();
  }
});
document.addEventListener('languagechange', render);
registering = new URLSearchParams(location.search).get('signup') === '1';
const inviteToken = new URL(destination(), location.origin).searchParams.get('invite');
render();
if (inviteToken)
  apiRequest(`/api/invites/${encodeURIComponent(inviteToken)}/preview`).then(
    (found) => {
      invite = found;
      render();
    },
    // The invitation page itself explains a link that no longer works.
    () => {},
  );
try {
  mailEnabled = Boolean((await apiRequest('/api/auth/config')).mail);
  render();
} catch {}
try {
  const { user } = await currentSession();
  if (user && !pendingRecovery) location.replace(destination());
} catch (problem) {
  fail(problem);
}
