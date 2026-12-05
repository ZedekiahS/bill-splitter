// Payment QR codes: each person uploads their WeChat Pay / Alipay / other
// collection code once in account settings, and the settlement page shows the
// payee's code next to "pay X to Y". The app only shows the picture; it never
// moves money.
export const PAYMENT_KINDS = [
  ['wechat', '微信收款码'],
  ['alipay', '支付宝收款码'],
  ['other', '其他收款码'],
];
const MAX_BYTES = 1024 * 1024;
const MAX_SIDE = 1200;
const kindName = (kind) => PAYMENT_KINDS.find(([id]) => id === kind)?.[1] || kind;
const version = (code) => Date.parse(code.updatedAt) || 0;

export const ownCodePath = (code) =>
  `/api/account/payment-codes/${encodeURIComponent(code.kind)}?v=${version(code)}`;
export const memberCodePath = (ledgerId, memberId, code) =>
  `/api/ledgers/${encodeURIComponent(ledgerId)}/members/${encodeURIComponent(memberId)}/payment-codes/${encodeURIComponent(code.kind)}?v=${version(code)}`;

// Phone screenshots are often larger than the 1 MB limit; shrink them in the
// browser while keeping enough pixels for the QR code to scan.
export async function codeImageData(file, { createBitmap = globalThis.createImageBitmap } = {}) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type))
    throw new Error('请上传 PNG、JPG 或 WebP 格式的收款码图片。');
  let blob = file;
  if (file.size > MAX_BYTES && createBitmap) {
    const bitmap = await createBitmap(file),
      scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height)),
      canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const encode = (type, quality) =>
      new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    blob = await encode('image/png');
    if (!blob || blob.size > MAX_BYTES) blob = await encode('image/jpeg', 0.92);
  }
  if (!blob || blob.size > MAX_BYTES)
    throw new Error('收款码图片不能超过 1 MB，请截图后裁剪再上传。');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function paymentCodeSlot(memberId, amountText) {
  return `<span class="payment-code-slot" data-payment-code-slot="${memberId}" data-amount="${amountText}"></span>`;
}

export function createPaymentCodes({
  apiRequest,
  openDialog,
  submitForm,
  errorSlot,
  toast,
  t,
  escape,
  memberName,
}) {
  const cache = new Map();
  async function ledgerCodes(ledgerId, fresh = false) {
    const hit = cache.get(ledgerId);
    if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.members;
    const { members } = await apiRequest(
      `/api/ledgers/${encodeURIComponent(ledgerId)}/payment-codes`,
    );
    cache.set(ledgerId, { at: Date.now(), members });
    return members;
  }

  // Fills the settlement page's slots with a button for payees who have codes.
  async function hydrate(root, ledgerId) {
    const slots = [...root.querySelectorAll('[data-payment-code-slot]')];
    if (!slots.length) return;
    let members;
    try {
      members = await ledgerCodes(ledgerId);
    } catch {
      return;
    }
    for (const slot of slots) {
      const memberId = slot.dataset.paymentCodeSlot;
      if (!members[memberId]?.length || !slot.isConnected) continue;
      slot.innerHTML = `<button class="button secondary small-button" data-payment-code-member="${escape(memberId)}" data-amount="${escape(slot.dataset.amount)}">${t('看收款码')}</button>`;
    }
  }

  async function show(ledgerId, memberId, amountText) {
    let codes;
    try {
      codes = (await ledgerCodes(ledgerId))[memberId] || [];
    } catch (error) {
      toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      return;
    }
    const name = escape(memberName(memberId));
    openDialog(
      t('付款给 {name}', { name }),
      `<p class="payment-code-amount">${t('应付 {amount}', { amount: escape(amountText) })}</p>${
        codes.length
          ? `<div class="payment-code-list">${codes
              .map(
                (code) =>
                  `<figure class="payment-code"><img src="${escape(memberCodePath(ledgerId, memberId, code))}" alt="${escape(t('{name}的{kind}', { name: memberName(memberId), kind: t(kindName(code.kind)) }))}"><figcaption><strong>${t(kindName(code.kind))}</strong>${code.note ? `<span>${escape(code.note)}</span>` : ''}</figcaption></figure>`,
              )
              .join('')}</div>`
          : `<p class="muted">${t('对方还没有上传收款码。')}</p>`
      }<p class="form-hint">${t('在手机上可以长按保存图片，再用微信或支付宝扫一扫识别。转账后请提醒对方在结算页记录收款。')}</p>`,
    );
  }

  async function manage() {
    let codes;
    try {
      ({ codes } = await apiRequest('/api/account/payment-codes'));
    } catch (error) {
      toast(t(error.message || '服务暂时不可用，请稍后重试。'));
      return;
    }
    const byKind = new Map(codes.map((code) => [code.kind, code]));
    openDialog(
      t('我的收款码'),
      `<p class="form-hint">${t('和你在同一个账本里的成员，在结算页给你转账时能看到这些收款码。')}</p><div class="payment-code-list">${PAYMENT_KINDS.map(
        ([kind, label]) => {
          const code = byKind.get(kind);
          return `<figure class="payment-code">${code ? `<img src="${escape(ownCodePath(code))}" alt="${escape(t(label))}">` : `<div class="payment-code-empty">${t('未上传')}</div>`}<figcaption><strong>${t(label)}</strong>${code?.note ? `<span>${escape(code.note)}</span>` : ''}<span class="payment-code-actions"><button class="text-link" data-payment-code-edit="${kind}">${t(code ? '更换' : '上传')}</button>${code ? `<button class="text-link" data-payment-code-remove="${kind}">${t('删除')}</button>` : ''}</span></figcaption></figure>`;
        },
      ).join('')}</div>`,
    );
    for (const button of document.querySelectorAll('[data-payment-code-edit]'))
      button.addEventListener('click', () => edit(button.dataset.paymentCodeEdit, byKind));
    for (const button of document.querySelectorAll('[data-payment-code-remove]'))
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await apiRequest('/api/account/payment-codes/remove', {
            method: 'POST',
            body: { kind: button.dataset.paymentCodeRemove },
          });
          cache.clear();
          manage();
        } catch (error) {
          button.disabled = false;
          toast(t(error.message || '服务暂时不可用，请稍后重试。'));
        }
      });
  }

  function edit(kind, byKind) {
    openDialog(
      t(kindName(kind)),
      `<form id="payment-code-form"><label class="form-field"><span class="field-label">${t('收款码图片')}</span><input class="form-input" name="image" type="file" accept="image/png,image/jpeg,image/webp" required></label><label class="form-field"><span class="field-label">${t('备注（可选）')}</span><input class="form-input" name="note" maxlength="60" value="${escape(byKind.get(kind)?.note || '')}" placeholder="${escape(t('例如：支付宝账号 138****0000'))}"></label><p class="form-hint">${t('在微信或支付宝里打开“收款码”，截图后上传。图片只给同账本的成员看。')}</p>${errorSlot()}<div class="form-actions"><button type="submit" class="button primary">${t('保存')}</button></div></form>`,
    );
    document.querySelector('#payment-code-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        const image = await codeImageData(data.get('image'));
        await apiRequest('/api/account/payment-codes', {
          method: 'POST',
          body: { kind, data: image, note: data.get('note') },
        });
        cache.clear();
        manage();
      }),
    );
  }

  return { hydrate, show, manage, clear: () => cache.clear() };
}
