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
    const { ai, receipts, receiptProvider } = await settings();
    const localReceipt = receiptProvider === 'windows';
    openDialog(
      t('智能记账'),
      `<form id="smart-entry-form"><label class="form-field"><span class="field-label">${t('用一句话描述')}</span><textarea class="form-input" name="text" rows="2" maxlength="200" placeholder="${t('例如：昨晚火锅 368 我付的 四个人平分')}"></textarea></label>${
        receipts
          ? `<label class="form-field"><span class="field-label">${t('或者拍一张小票')}</span><input class="form-input" name="photo" type="file" accept="image/*" capture="environment"></label><p class="form-hint">${t(localReceipt ? '小票由服务器上的 Windows OCR 在本机识别，保存后作为收据附在账单上。' : '小票图片会发送给 AI 服务识别，识别后也会作为收据附在账单上。')}</p>${localReceipt ? `<label class="form-field"><span>${t('小票币种（票面未注明时使用）')}</span><select class="form-select" name="receiptCurrency">${expenseCurrencies.map((code) => `<option${code === snapshot().ledger.currency ? ' selected' : ''}>${code}</option>`).join('')}</select></label>` : ''}`
          : ''
      }<p class="form-hint">${t(ai || receipts ? '识别结果会先填进记账表单，请核对金额、付款人和分摊成员后再保存。' : '会按关键词识别金额、日期、付款人和人数，结果先填进记账表单，请核对后再保存。')}</p>${errorSlot()}<div class="form-actions"><button type="submit" class="button primary">${t('识别并填写')}</button></div></form>`,
    );
    document.querySelector('#smart-entry-form').addEventListener('submit', (event) =>
      submitForm(event, async (data) => {
        const text = String(data.get('text') || '').trim(),
          file = data.get('photo');
        const photo = file && file.size ? file : null;
        if (!text && !photo) throw new Error('请用一句话描述这笔账，不超过 200 个字。');
        const ledgerId = snapshot().ledger.id;
        let draft;
        if (photo) {
          const image = await photoData(photo);
          const receipt = await apiRequest(
            `/api/ledgers/${encodeURIComponent(ledgerId)}/assist/receipt`,
            {
              method: 'POST',
              body: localReceipt ? { ...image, currency: data.get('receiptCurrency') } : image,
            },
          );
          draft = { ...receipt.draft, currency: receipt.currency || receipt.draft.currency };
        } else if (local())
          draft = toDraft(
            parseSentence(text, {
              today: today(),
              memberNames: snapshot().members.map((m) => m.name),
            }),
            snapshot(),
            uid(),
          );
        else
          ({ draft } = await apiRequest(
            `/api/ledgers/${encodeURIComponent(ledgerId)}/assist/sentence`,
            { method: 'POST', body: { text } },
          ));
        if (snapshot()?.ledger.id !== ledgerId) return;
        await onDraft(draft, photo ? [photo] : []);
        if (draft.headcount && draft.participantIds.length !== draft.headcount)
          toast(t('提到 {count} 个人，请在表单里勾选实际参与的成员。', { count: draft.headcount }));
      }),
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
