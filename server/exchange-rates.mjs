import { expenseCurrencies } from '../public/scripts/exchange-rate.mjs';
import { validateDate } from '../public/scripts/ledger-core.mjs';
import { HttpError } from './auth.mjs';

export function exchangeRateService(fetchRates = fetch) {
  const cache = new Map();
  const pending = new Map();
  const unavailable = () => new HttpError(503, '暂时查不到参考汇率，请手动填写。');

  async function quote(date, from, to) {
    const start = new Date(date + 'T00:00:00Z');
    start.setUTCDate(start.getUTCDate() - 14);
    const since = start.toISOString().slice(0, 10);
    const query = new URLSearchParams({
      providers: 'ECB',
      base: from,
      quotes: to,
      from: since,
      to: date,
    });
    let rows;
    try {
      const response = await fetchRates('https://api.frankfurter.dev/v2/rates?' + query, {
        signal: AbortSignal.timeout(6500),
        redirect: 'error',
      });
      if (!response.ok) throw unavailable();
      rows = await response.json();
    } catch {
      throw unavailable();
    }
    if (!Array.isArray(rows)) throw unavailable();
    const row = rows
      .filter(
        (r) =>
          r?.base === from &&
          r.quote === to &&
          typeof r.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(r.date) &&
          r.date >= since &&
          r.date <= date &&
          Number.isFinite(r.rate) &&
          r.rate > 0,
      )
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!row) throw unavailable();
    return { rate: String(row.rate), rateDate: row.date, source: 'ECB' };
  }

  return async ({ date, from, to }) => {
    validateDate(date);
    // An expense entered in UTC+14 may already have tomorrow's UTC calendar date.
    const latestLocalDate = new Date(Date.now() + 14 * 3600000).toISOString().slice(0, 10);
    if (
      !expenseCurrencies.includes(from) ||
      !expenseCurrencies.includes(to) ||
      from === to ||
      date > latestLocalDate
    ) {
      throw new HttpError(400, '请选择有效的汇率日期与币种。');
    }
    const key = [date, from, to].join('/');
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) return cached.value;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 16) throw unavailable();
    const request = quote(date, from, to)
      .then((value) => {
        cache.set(key, { value, until: Date.now() + 3600000 });
        if (cache.size > 512) cache.delete(cache.keys().next().value);
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}
