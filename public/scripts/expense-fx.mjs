import { formatMoney, parseMoney, wholeCurrencies } from './ledger-core.mjs';
import { t } from './i18n.mjs';
import {
  convertToLedgerCents,
  expenseCurrencies,
  lookupExchangeRate,
  normalizeFx,
} from './exchange-rate.mjs';

const escapeText = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const rateLabel = (fx) =>
  t(fx.source === 'ECB' ? '欧洲央行参考汇率 · {date}' : '手动汇率 · {date}', { date: fx.rateDate });

export function fxDetailsMarkup(expense, ledgerCurrency) {
  if (!expense.fx) return '';
  const fx = expense.fx;
  const posting = expense.fxPosting
    ? `<p class="detail-meta">${t('原折算金额')} ${formatMoney(expense.amountCents, ledgerCurrency)} · ${t('实际扣款总额')} ${formatMoney(expense.fxPosting.amountCents, ledgerCurrency)}</p>`
    : '';
  return `<p class="form-hint">${t('原币金额')} · ${escapeText(formatMoney(fx.originalAmountCents, fx.currency))} (${escapeText(fx.currency)}) · 1 ${escapeText(fx.currency)} = ${escapeText(fx.rate)} ${escapeText(ledgerCurrency)} · ${escapeText(rateLabel(fx))}</p>${posting}`;
}

export function mountExpenseFx({
  form,
  ledgerCurrency,
  initial,
  editing,
  templateMode,
  recovered,
  changed,
  defaultCurrency = null,
  // Where the closed currency panel waits; without it, it follows the amount.
  home = null,
  lookup = lookupExchangeRate,
}) {
  const ledgerInput = form.elements.amount,
    dateInput = form.elements.date;
  const amountField = ledgerInput.closest('label');
  if (templateMode) {
    if (initial.fx)
      amountField.insertAdjacentHTML(
        'afterend',
        `<p class="form-hint">${t('模板以账本币种保存金额。记账时可按当日汇率填写外币。')}</p>`,
      );
    return;
  }
  if (editing) {
    if (!initial.fx) return;
    dateInput.value = initial.date;
    dateInput.readOnly = true;
    amountField.insertAdjacentHTML(
      'afterend',
      fxDetailsMarkup(initial, ledgerCurrency) +
        `<p class="form-hint">${t('已入账的原币金额、汇率和账单日期保留原值。')}</p>`,
    );
    return { active: () => true, amount: () => initial.amountCents, metadata: () => initial.fx };
  }
  const currencyOptions = [
    ledgerCurrency,
    ...expenseCurrencies.filter((code) => code !== ledgerCurrency),
  ]
    .map((code) => `<option value="${escapeText(code)}">${escapeText(code)}</option>`)
    .join('');
  const amountHint =
    initial.receiptCurrency && initial.receiptCurrency !== ledgerCurrency && initial.items?.length
      ? t('小票条目和小费用 {currency} 填写，汇率只换算一次。', {
          currency: escapeText(initial.receiptCurrency),
        })
      : t('逐项和按金额分摊时，请用账本币种 {currency} 填写各项金额。', {
          currency: escapeText(ledgerCurrency),
        });
  amountField.insertAdjacentHTML(
    'afterend',
    `<details class="entry-fx"><summary>${t('外币金额与汇率')}</summary>
    <label class="form-field"><span>${t('付款币种')}</span><select class="form-select" name="fxCurrency">${currencyOptions}</select></label>
    <div data-fx-fields hidden>
      <label class="form-field" data-fx-original><span data-fx-original-label></span><input class="form-input amount-input" name="fxOriginal" inputmode="decimal"></label>
      <label class="form-field"><span data-fx-rate-label></span><input class="form-input" name="fxRate" inputmode="decimal"></label>
      <button type="button" class="text-link" data-fx-lookup>${t('按账单日期查询参考汇率')}</button>
      <p class="form-hint" role="status" data-fx-status></p>
      <p class="form-hint">${amountHint}</p>
    </div></details>`,
  );
  const panel = form.querySelector('.entry-fx');
  const { fxCurrency: currency, fxOriginal: original, fxRate: rate } = form.elements;
  const status = panel.querySelector('[data-fx-status]');
  let source = recovered?.source || 'ECB',
    rateDate = recovered?.rateDate || '';
  let requestedDate = recovered?.requestedDate || '',
    lookupSequence = 0;
  let previousAmount = recovered?.previousAmount ?? ledgerInput.value;
  let selectedCurrency = expenseCurrencies.includes(recovered?.currency)
    ? recovered.currency
    : !recovered && expenseCurrencies.includes(defaultCurrency)
      ? defaultCurrency
      : ledgerCurrency;
  const active = () => selectedCurrency !== ledgerCurrency;
  const amountLabel = amountField.querySelector('.field-label'),
    plainAmountLabel = amountLabel?.textContent;
  function displayStatus() {
    status.textContent = rateDate && rate.value ? rateLabel({ source, rateDate }) : '';
  }
  function displayFields() {
    panel.querySelector('[data-fx-fields]').hidden = !active();
    const whole = wholeCurrencies.has(currency.value);
    panel.querySelector('[data-fx-original-label]').textContent = t('原币金额 · {currency}', {
      currency: currency.value,
    });
    original.inputMode = whole ? 'numeric' : 'decimal';
    original.placeholder = whole ? '0' : '0.00';
    // The amount to type comes first; the ledger amount below it is calculated.
    if (active()) {
      if (amountField.previousElementSibling !== panel) amountField.before(panel);
    } else if ((home || amountField).nextElementSibling !== panel)
      (home || amountField).after(panel);
    if (amountLabel)
      amountLabel.textContent = active()
        ? t('折合 {currency}（自动计算）', { currency: ledgerCurrency })
        : plainAmountLabel;
    panel.querySelector('[data-fx-rate-label]').textContent = t('汇率：1 {from} 折合多少 {to}', {
      from: currency.value,
      to: ledgerCurrency,
    });
  }
  async function requestRate(keepCurrent = false) {
    const seq = ++lookupSequence;
    const date = dateInput.value,
      from = currency.value;
    const previous =
      keepCurrent && requestedDate === date && rateDate && rate.value
        ? { rate: rate.value, rateDate, source }
        : null;
    requestedDate = date;
    if (!previous) {
      rateDate = '';
      source = 'ECB';
      rate.value = '';
    }
    status.textContent = date && active() ? t('正在查询参考汇率…') : '';
    changed();
    if (!date || !active()) return;
    try {
      const quote = await lookup({ date, from, to: ledgerCurrency });
      if (
        seq !== lookupSequence ||
        !form.isConnected ||
        date !== dateInput.value ||
        from !== currency.value
      )
        return;
      rate.value = quote.rate;
      rateDate = quote.rateDate;
      source = quote.source;
      displayStatus();
    } catch {
      if (
        seq !== lookupSequence ||
        !form.isConnected ||
        date !== dateInput.value ||
        from !== currency.value
      )
        return;
      if (previous) {
        rate.value = previous.rate;
        rateDate = previous.rateDate;
        source = previous.source;
        status.textContent = t('参考汇率暂不可用，已保留现有汇率。') + ' ' + rateLabel(previous);
      } else status.textContent = t('参考汇率暂不可用。请手动填写，或稍后重试。');
    }
    changed();
  }
  const originalText = (cents) =>
    (cents / 100).toFixed(wholeCurrencies.has(selectedCurrency) && cents % 100 === 0 ? 0 : 2);
  function originalCents() {
    const cents = parseMoney(original.value);
    if (wholeCurrencies.has(currency.value) && cents % 100 !== 0)
      throw new Error('日元和韩元没有小数，请填写整数金额。');
    return cents;
  }
  currency.value = selectedCurrency;
  original.value =
    recovered?.original ??
    (initial.originalAmountCents ? originalText(initial.originalAmountCents) : '');
  rate.value = recovered?.rate || '';
  panel.open = active();
  displayFields();
  displayStatus();
  currency.addEventListener('change', () => {
    if (!active()) {
      previousAmount = ledgerInput.value;
      // An amount typed before choosing the currency was the amount on the bill.
      original.value ||= ledgerInput.value;
    }
    selectedCurrency = currency.value;
    displayFields();
    if (active()) {
      void requestRate();
      original.focus();
    } else {
      lookupSequence++;
      rateDate = '';
      requestedDate = '';
      rate.value = '';
      original.value = '';
      ledgerInput.value = previousAmount;
      displayStatus();
      changed();
      currency.focus();
    }
  });
  dateInput.addEventListener('change', () => {
    if (active() && requestedDate !== dateInput.value) void requestRate();
  });
  rate.addEventListener('input', () => {
    lookupSequence++;
    source = 'manual';
    requestedDate = dateInput.value;
    rateDate = dateInput.value;
    displayStatus();
  });
  panel.querySelector('[data-fx-lookup]').addEventListener('click', () => void requestRate(true));
  // Resume an interrupted lookup only after the editor has finished restoring its draft.
  if (active() && (!rate.value || requestedDate !== dateInput.value)) {
    queueMicrotask(() => {
      if (form.isConnected && active() && !lookupSequence) void requestRate();
    });
  }
  function amount() {
    if (!rate.value || !original.value || !rateDate || requestedDate !== dateInput.value)
      throw new Error('请填写原币金额和汇率。');
    return convertToLedgerCents(originalCents(), rate.value);
  }
  function metadata(cents) {
    const fx = {
      currency: currency.value,
      originalAmountCents: originalCents(),
      rate: rate.value,
      rateDate,
      source,
    };
    return normalizeFx(fx, ledgerCurrency, dateInput.value, cents);
  }
  if (active()) original.focus();
  return {
    active,
    amount,
    metadata,
    pauseLookup: () => {
      lookupSequence++;
      displayStatus();
    },
    capture: () =>
      active()
        ? {
            currency: currency.value,
            original: original.value,
            rate: rate.value,
            rateDate,
            source,
            requestedDate,
            previousAmount,
          }
        : undefined,
  };
}
