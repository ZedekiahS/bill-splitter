import { fail } from './domain-error.mjs';
import { assertCents, validateDate, wholeCurrencies } from './ledger-core.mjs';
import { apiFetch } from './api-config.mjs';

export const expenseCurrencies = [
  'CNY',
  'USD',
  'EUR',
  'GBP',
  'HKD',
  'JPY',
  'KRW',
  'THB',
  'SGD',
  'CAD',
  'AUD',
  'CHF',
];

export function convertToLedgerCents(originalAmountCents, rate) {
  assertCents(originalAmountCents);
  if (typeof rate !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,10})?$/.test(rate)) {
    throw fail('请填写有效的正汇率，最多 10 位小数。');
  }
  const [integer, fraction = ''] = rate.split('.');
  const numerator = BigInt(integer + fraction);
  if (!numerator) throw fail('请填写有效的正汇率，最多 10 位小数。');
  const denominator = 10n ** BigInt(fraction.length);
  // Round half up exactly once, in ledger cents.
  const result = (BigInt(originalAmountCents) * numerator * 2n + denominator) / (denominator * 2n);
  if (result < 1n || result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw fail('折算金额超出范围或不足一分。');
  }
  return Number(result);
}

export function normalizeFx(fx, ledgerCurrency, expenseDate, amountCents) {
  if (fx == null) return null;
  const { currency, originalAmountCents, rate, rateDate, source } = fx;
  if (
    !expenseCurrencies.includes(currency) ||
    !expenseCurrencies.includes(ledgerCurrency) ||
    currency === ledgerCurrency ||
    !['ECB', 'manual'].includes(source)
  ) {
    throw fail('请选择有效的原币和汇率来源。');
  }
  if (
    validateDate(rateDate) > validateDate(expenseDate) ||
    (source === 'manual' && rateDate !== expenseDate)
  ) {
    throw fail('汇率日期与消费日期不符。');
  }
  if (wholeCurrencies.has(currency) && originalAmountCents % 100 !== 0) {
    throw fail('日元和韩元没有小数，请填写整数金额。');
  }
  if (convertToLedgerCents(originalAmountCents, rate) !== amountCents) {
    throw fail('原币金额折算后与账本金额不符。');
  }
  return { currency, originalAmountCents, rate, rateDate, source };
}

export async function lookupExchangeRate({ date, from, to }) {
  const url = '/api/exchange-rate?' + new URLSearchParams({ date, from, to });
  // apiFetch applies the configured API base, so packaged app shells reach the server.
  const response = await apiFetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw fail('暂时查不到参考汇率，请手动填写。');
  return response.json();
}
