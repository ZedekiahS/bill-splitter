// Reminder settings: Web Push on this device, optional email, and after how
// many days an unpaid debt is mentioned. The server sends at most one
// notification per new item, never between 21:00 and 09:00 local time.
export const OVERDUE_CHOICES = [
  [3, '欠款超过 3 天'],
  [7, '欠款超过 7 天'],
  [14, '欠款超过 14 天'],
  [30, '欠款超过 30 天'],
  [0, '不提醒欠款'],
];

// VAPID public keys are URL-safe base64; PushManager wants the raw bytes.
export function applicationServerKey(base64) {
  const padded = base64
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function registration() {
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in globalThis) ||
    !globalThis.isSecureContext
  )
    return null;
  return navigator.serviceWorker.getRegistration('/').catch(() => null);
}
export async function currentSubscription() {
  return (await registration())?.pushManager.getSubscription().catch(() => null) || null;
}

export function createReminderSettings({
  apiRequest,
  openDialog,
  submitForm,
  errorSlot,
  toast,
  t,
  escape,
  language,
}) {
  const environment = () => ({
    language: language() === 'en' ? 'en' : 'zh',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  async function enableDevice(config) {
    const reg = await registration();
    if (!reg)
      throw new Error('这个浏览器不支持通知。iPhone 需要先“添加到主屏幕”，再从桌面图标打开。');
    if ((await Notification.requestPermission()) !== 'granted')
      throw new Error('通知权限被拒绝了，请在浏览器的网站设置里允许通知。');
    const subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey(config.publicKey),
    });
    await apiRequest('/api/reminders/subscribe', {
      method: 'POST',
      body: { subscription: subscription.toJSON(), ...environment() },
    });
  }
  // Stops this device's notifications for the signed-in account.
  async function forgetDevice() {
    const subscription = await currentSubscription();
    if (!subscription) return;
    await apiRequest('/api/reminders/unsubscribe', {
      method: 'POST',
      body: { endpoint: subscription.endpoint },
    }).catch(() => {});
    await subscription.unsubscribe().catch(() => {});
  }

  async function open() {
    let config;
    try {
      config = await apiRequest('/api/reminders');
    } catch (error) {
      toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      return;
    }
    const subscribed = Boolean(await currentSubscription()),
      canPush = config.push && Boolean(await registration());
    const device = !config.push
      ? `<p class="muted">${t('服务器还没有开启推送通知。')}</p>`
      : !canPush
        ? `<p class="muted">${t('这个浏览器不支持通知。iPhone 需要先“添加到主屏幕”，再从桌面图标打开。')}</p>`
        : `<div class="form-actions reminder-device"><span>${t(subscribed ? '这台设备已开启通知' : '这台设备未开启通知')}</span><button type="button" class="button secondary" data-reminder-device="${subscribed ? 'off' : 'on'}">${t(subscribed ? '关闭这台设备的通知' : '在这台设备上开启通知')}</button>${config.devices ? `<button type="button" class="text-link" data-reminder-test>${t('发一条测试通知')}</button>` : ''}</div>`;
    const emailHint = !config.mail
      ? t('服务器还没有配置邮件服务。')
      : !config.emailVerified
        ? t('验证邮箱后才能开启邮件提醒。')
        : t('有新的待处理事项时，同时发一封邮件。');
    openDialog(
      t('提醒设置'),
      `<p class="form-hint">${t('有人申请认领成员、周期账单到期、或你的欠款超过设定天数时提醒你。同一件事只提醒一次，欠款每周最多一次；晚 9 点到早 9 点不发送。')}</p><h3>${t('通知')}</h3>${device}<form id="reminder-form"><label class="checkbox-field"><input type="checkbox" name="email" ${config.prefs.email ? 'checked' : ''} ${config.mail && config.emailVerified ? '' : 'disabled'}> ${t('邮件提醒')}</label><p class="form-hint">${escape(emailHint)}</p><label class="form-field"><span class="field-label">${t('欠款提醒')}</span><select class="form-select" name="overdueDays">${OVERDUE_CHOICES.map(([days, label]) => `<option value="${days}" ${config.prefs.overdueDays === days ? 'selected' : ''}>${t(label)}</option>`).join('')}</select></label>${errorSlot()}<div class="form-actions"><button type="submit" class="button primary">${t('保存')}</button></div></form>`,
    );
    document.querySelector('[data-reminder-device]')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        if (button.dataset.reminderDevice === 'on') await enableDevice(config);
        else await forgetDevice();
        open();
      } catch (error) {
        button.disabled = false;
        toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      }
    });
    document.querySelector('[data-reminder-test]')?.addEventListener('click', async (event) => {
      event.currentTarget.disabled = true;
      try {
        await apiRequest('/api/reminders/test', { method: 'POST', body: {} });
        toast(t('测试通知已发送。'));
      } catch (error) {
        toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      }
    });
    document.querySelector('#reminder-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        await apiRequest('/api/reminders/settings', {
          method: 'POST',
          body: {
            email: data.get('email') === 'on',
            overdueDays: Number(data.get('overdueDays')),
            ...environment(),
          },
        });
        toast(t('提醒设置已保存。'));
        open();
      }),
    );
  }

  return { open, forgetDevice };
}
