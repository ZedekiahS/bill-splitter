import { expenseCurrencies } from './exchange-rate.mjs';
// "Smart entry" dialog: describe a bill in one sentence, or photograph a
// receipt. The result opens the normal expense form pre-filled; nothing is
// saved until the person checks it and presses Save.
import { parseSentence, toDraft } from './quick-entry.mjs';

const MAX_SIDE = 1600;
const MAX_BYTES = 4 * 1024 * 1024;

// Shrinks a phone photo so it uploads quickly; text stays legible at 1600 px.
export async function photoData(file, { createBitmap = globalThis.createImageBitmap } = {}) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) && !/^image\/hei[cf]$/.test(file.type))
    throw new Error('请拍照或选择 JPG、PNG、WebP 图片。');
  let blob = file,
    mime = file.type;
  if (createBitmap && (file.size > 1024 * 1024 || !/^image\/(jpeg|png|webp)$/.test(file.type))) {
    const bitmap = await createBitmap(file),
      scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height)),
      canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    mime = 'image/jpeg';
  }
  if (!blob || blob.size > MAX_BYTES || !/^image\/(jpeg|png|webp)$/.test(mime))
    throw new Error('图片不能超过 5 MB。');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mime, data: btoa(binary) };
}

export function createSmartEntry({
  apiRequest,
  openDialog,
  submitForm,
  errorSlot,
  toast,
  t,
  local,
  snapshot,
  uid,
  today,
  onDraft,
}) {
  let config = null;
  async function settings() {
    if (local()) return { ai: false, receipts: false };
    if (!config)
      try {
        config = await apiRequest('/api/assist');
      } catch {
        return { ai: false, receipts: false };
      }
    return config;
  }

  async function open() {
    const ledgerId = snapshot().ledger.id,
      userId = uid(),
      sameLedger = () => snapshot()?.ledger.id === ledgerId && uid() === userId;
    const { receipts, receiptProvider } = await settings();
    if (!sameLedger()) return;
    const windows = receiptProvider === 'windows';
    const source = receipts
      ? `<label class="form-field"><span class="field-label">${t('识别方式')}</span>
          <select class="form-select" name="receiptSource">
            <option value="browser">${t('本机识别')}</option>
            <option value="server">${windows ? t('服务器识别 · Windows OCR') : t('云端识别 · AI')}</option>
          </select>
        </label>`
      : '';
    const operation = openDialog(
      t('智能记账'),
      `<form id="smart-entry-form">
        <fieldset class="scan-fields">
          <label class="form-field"><span class="field-label">${t('用一句话描述')}</span>
            <textarea class="form-input" name="text" rows="2" maxlength="200" placeholder="${t('例如：昨晚火锅 368 我付的 四个人平分')}"></textarea>
          </label>
          <label class="form-field"><span class="field-label">${t('或者拍一张小票')}</span>
            <input class="form-input" name="photo" type="file" accept="image/*" capture="environment">
          </label>
          <div data-photo-options hidden>
            ${source}
            <div class="form-grid">
              <label class="form-field"><span class="field-label">${t('小票语言')}</span>
                <select class="form-select" name="receiptLanguage">
                  <option value="eng">${t('英文')}</option>
                  <option value="eng+chi_sim">${t('中英文')}</option>
                </select>
              </label>
              <label class="form-field"><span class="field-label">${t('小票币种')}</span>
                <select class="form-select" name="receiptCurrency">${expenseCurrencies.map((code) => `<option${code === snapshot().ledger.currency ? ' selected' : ''}>${code}</option>`).join('')}</select>
              </label>
            </div>
            <label class="checkbox-field"><input type="checkbox" name="attachReceipt">
              <span>${local() ? t('将照片附在本机账单上') : t('附上照片，保存账单后成员可见')}</span>
            </label>
          </div>
          <p class="form-hint" data-privacy aria-live="polite"></p>
        </fieldset>
        <p class="form-hint">${t('识别结果会先填进记账表单，请核对金额、付款人和分摊成员后再保存。')}</p>
        ${errorSlot()}
        <p class="form-hint" role="status"></p>
        <div class="form-actions">
          <button type="button" class="button secondary" data-cancel-scan hidden>${t('取消识别')}</button>
          <button type="submit" class="button primary">${t('识别并填写')}</button>
        </div>
      </form>`,
    );
    const form = operation.element.querySelector('#smart-entry-form'),
      fields = form.elements,
      current = () => operation.canSubmit(form) && sameLedger();
    function describeSource() {
      const server = fields.receiptSource?.value === 'server';
      fields.receiptLanguage.closest('label').hidden = server;
      fields.receiptCurrency.closest('label').hidden = server && !windows;
      const hint = form.querySelector('[data-privacy]');
      if (server)
        hint.textContent = windows
          ? t('照片会上传到账本服务器，由 Windows OCR 识别。')
          : t('照片会通过账本服务器发送给 AI 服务识别。');
      else
        hint.textContent =
          fields.attachReceipt.checked && !local()
            ? t('照片在本机识别，保存账单时会上传附件。')
            : t('在本机识别，不上传照片。首次使用会从本站下载识别模型。');
    }
    fields.receiptSource?.addEventListener('change', describeSource);
    fields.attachReceipt.addEventListener('change', describeSource);
    fields.photo.addEventListener('change', () => {
      form.querySelector('[data-photo-options]').hidden = !fields.photo.files.length;
      // Consent to sending or attaching one photo never carries over to another.
      if (fields.receiptSource) fields.receiptSource.value = 'browser';
      fields.attachReceipt.checked = false;
      describeSource();
    });
    describeSource();

    async function scan(file, data) {
      const controller = new AbortController(),
        cancel = form.querySelector('[data-cancel-scan]'),
        status = form.querySelector('[role=status]');
      const stop = () => controller.abort();
      const onClose = () => {
        if (!current()) stop();
      };
      cancel.hidden = false;
      cancel.addEventListener('click', stop);
      operation.element.addEventListener('close', onClose);
      status.textContent = t('正在加载识别模型…');
      try {
        const { recognizeBrowserReceipt } = await import('./browser-ocr.mjs').catch(() => {
          throw new Error('无法加载本机识别资源，请检查网络后重试。');
        });
        if (!current() || controller.signal.aborted) return;
        const parsed = await recognizeBrowserReceipt(file, {
          currency: data.get('receiptCurrency'),
          language: data.get('receiptLanguage'),
          signal: controller.signal,
          onProgress: (value) => {
            if (value > 0)
              status.textContent = t('识别进度 {progress}%', { progress: Math.round(value * 100) });
          },
        });
        if (!current() || controller.signal.aborted) return;
        const draft = toDraft(parsed, snapshot(), userId, { receipt: true });
        if (draft.title === '小票消费') draft.title = t('小票消费');
        for (const item of draft.items) if (item.title === '消费小计') item.title = t('消费小计');
        return draft;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        cancel.removeEventListener('click', stop);
        operation.element.removeEventListener('close', onClose);
        cancel.hidden = true;
        status.textContent = '';
      }
    }

    form.addEventListener('submit', (event) =>
      submitForm(
        event,
        async (data) => {
          const text = String(data.get('text') || '').trim(),
            file = data.get('photo');
          const photo = file && file.size ? file : null;
          if (!text && !photo) throw new Error('请输入描述或选择一张小票照片。');
          form.querySelector('#form-error').hidden = true;
          form.querySelector('[type=submit]').textContent = t('正在识别…');
          const input = form.querySelector('fieldset');
          input.disabled = true;
          try {
            let draft;
            if (photo && receipts && data.get('receiptSource') === 'server') {
              const image = await photoData(photo);
              if (!current()) return;
              const receipt = await apiRequest(
                `/api/ledgers/${encodeURIComponent(ledgerId)}/assist/receipt`,
                {
                  method: 'POST',
                  body: windows ? { ...image, currency: data.get('receiptCurrency') } : image,
                },
              );
              draft = { ...receipt.draft, currency: receipt.currency || receipt.draft.currency };
            } else if (photo) draft = await scan(photo, data);
            else if (local())
              draft = toDraft(
                parseSentence(text, {
                  today: today(),
                  memberNames: snapshot().members.map((m) => m.name),
                }),
                snapshot(),
                userId,
              );
            else
              ({ draft } = await apiRequest(
                `/api/ledgers/${encodeURIComponent(ledgerId)}/assist/sentence`,
                { method: 'POST', body: { text } },
              ));
            if (!current() || !draft) return;
            await onDraft(draft, photo && data.has('attachReceipt') ? [photo] : []);
            if (draft.headcount && draft.participantIds.length !== draft.headcount)
              toast(
                t('提到 {count} 个人，请在表单里勾选实际参与的成员。', { count: draft.headcount }),
              );
          } finally {
            input.disabled = false;
          }
        },
        current,
      ),
    );
  }
  return { open };
}

// The expense form's options for a recognized draft.
export function expenseOptions(draft, entryId, ledgerCurrency) {
  const foreign = draft.currency && draft.currency !== ledgerCurrency;
  if (
    foreign &&
    (!expenseCurrencies.includes(draft.currency) || !expenseCurrencies.includes(ledgerCurrency))
  )
    throw new Error('识别到暂不支持的外币，请核对币种并手动折算后记账。');
  return {
    entryId,
    participantIds: draft.participantIds,
    suggestedDate: draft.date || undefined,
    initial: {
      title: draft.title,
      amountCents: foreign ? undefined : draft.amountCents || undefined,
      ...(foreign
        ? { foreignCurrency: draft.currency, originalAmountCents: draft.amountCents }
        : {}),
      payerMemberId: draft.payerMemberId || undefined,
      category: draft.category,
      note: draft.merchant && draft.merchant !== draft.title ? draft.merchant : undefined,
      ...((!foreign || draft.receipt) && draft.items?.length ? { items: draft.items } : {}),
      ...(draft.receipt
        ? {
            receiptCurrency: draft.currency || ledgerCurrency,
            receiptTotalCents: draft.amountCents,
            adjustments: draft.adjustments,
            tipUnconfirmed: draft.tipUnconfirmed,
          }
        : {}),
    },
  };
}
