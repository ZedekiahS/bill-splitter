// Shared parts of the emailed 6-digit code forms (sign-in page and account settings).
import { t } from './i18n.mjs';

const RESEND_SECONDS = 60; // The server refuses a second code within the same time.

export const codeInput = (name = 'code') =>
  `<input class="form-input" name="${name}" inputmode="numeric" autocomplete="one-time-code" pattern="\\s*(\\d\\s*){6}" maxlength="12" required>`;

// A send button that counts down before another code can be requested.
export function resendButton(button) {
  let until = 0,
    sent = false,
    busy = false,
    timer = null;
  const paint = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0 || !button.isConnected) {
      clearInterval(timer);
      timer = null;
    }
    button.disabled = busy || left > 0;
    button.textContent =
      left > 0
        ? t('{seconds} 秒后可重新发送', { seconds: left })
        : t(sent ? '重新发送验证码' : '发送验证码');
  };
  document.addEventListener('languagechange', paint);
  paint();
  return {
    setBusy(value) {
      busy = value;
      paint();
    },
    started() {
      sent = true;
      until = Date.now() + RESEND_SECONDS * 1000;
      clearInterval(timer);
      timer = setInterval(paint, 1000);
      paint();
    },
    reset() {
      sent = false;
      until = 0;
      paint();
    },
  };
}
