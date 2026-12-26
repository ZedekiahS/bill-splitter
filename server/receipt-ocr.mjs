import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HttpError } from './auth.mjs';
import { expenseCurrencies } from '../public/scripts/exchange-rate.mjs';
import { wholeCurrencies } from '../public/scripts/ledger-core.mjs';

const worker = fileURLToPath(new URL('./windows-ocr.ps1', import.meta.url));
let running = 0;

// OCR may read the pound sign as a 2, E or euro. Never discard a leading
// digit from the text alone. Isolate the first glyph at the word boundary.
function printedPound(prefix) {
  if (!prefix) return false;
  const pixels = Buffer.from(prefix, 'base64');
  const side = Math.sqrt(pixels.length);
  const dark = Math.min(...pixels),
    light = Math.max(...pixels);
  if (light - dark < 70) return false;
  const ink = (x, y) => pixels[y * side + x] < (dark + light) / 2;
  const rows = Array(side).fill(0);
  let width = 0;
  for (let x = 0; x < side; x++) {
    let blank = true;
    for (let y = 0; y < side; y++) {
      if (!ink(x, y)) continue;
      blank = false;
      rows[y]++;
    }
    if (blank && width) break;
    if (!blank) width++;
  }
  const height = rows.findLastIndex(Boolean) + 1;
  if (height < 12 || width < height * 0.42 || width > height * 0.9) return false;
  // A pound has one crossbar and a broad foot. A 2 lacks the crossbar,
  // and a euro has two separate bars and a curved foot.
  const middle = rows.slice(Math.floor(height * 0.33), Math.ceil(height * 0.68));
  const bars = middle.map((count) => (count >= width * 0.58 ? '#' : '.')).join('');
  return (
    /^\.+#+\.+$/.test(bars) && Math.max(...rows.slice(Math.floor(height * 0.8))) >= width * 0.8
  );
}

function amountWord({ text, prefix }) {
  const match = /^[2E€£](\d[\d,]*\.[0-9O]{2})$/i.exec(text);
  if (!match || (!text.startsWith('£') && !printedPound(prefix))) return text;
  return '£' + match[1].replace(/o/gi, '0');
}

// Windows OCR can return the labels and right-aligned prices as separate columns.
export function receiptLines(words) {
  const rows = [];
  for (const w of [...words].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))) {
    const center = w.y + w.h / 2;
    let row = rows.at(-1);
    if (!row || center - row.center > Math.min(row.height, w.h) * 0.55) {
      row = { center, height: w.h, words: [] };
      rows.push(row);
    }
    row.words.push(w);
  }
  return rows.map((row) =>
    row.words
      .sort((a, b) => a.x - b.x)
      .map(amountWord)
      .join(' '),
  );
}
const codes = expenseCurrencies.join('|');
const isoCurrency = new RegExp('\\b(' + codes + ')\\b', 'i');
function receiptMoney(lines, fallback) {
  const text = lines.join(' ');
  const isoCode = text.match(isoCurrency)?.[1]?.toUpperCase();
  const symbol = text.match(/([£€₩฿])\s*\d/)?.[1];
  // ¥ alone cannot distinguish yuan from yen. Keep the selected currency in that case.
  const currency =
    isoCode ?? { '£': 'GBP', '€': 'EUR', '₩': 'KRW', '฿': 'THB' }[symbol] ?? fallback;
  const whole = wholeCurrencies.has(currency);
  const fraction = whole ? String.raw`(?:\s*\.\s*00)?` : String.raw`\s*\.\s*\d{2}`;
  const marker = `(?:${codes})`;
  const price = String.raw`(?:${marker}\s*)?[$€£¥₩฿]?\s*([-−]?\d{1,9}(?:,\d{3})*${fraction})\s*${marker}?\s*$`;
  const moneyOnly = new RegExp('^' + price, 'i');
  const moneyAtEnd = new RegExp('(?:^|\\s|:|(?=[$€£¥₩฿]))' + price, 'i');
  function endValue(line) {
    const match = moneyAtEnd.exec(line);
    if (!match) return null;
    const amount = match[1].replace(/[,\s]/g, '').replace('−', '-');
    const cents = amount.includes('.') ? Number(amount.replace('.', '')) : Number(amount) * 100;
    return Number.isSafeInteger(cents) && cents >= 0 && cents <= 99999999999 ? cents : null;
  }
  return { currency, moneyAtEnd, moneyOnly, endValue };
}
const decimal = (cents) => (cents / 100).toFixed(2);
const labels = [
  ['paid', /^(?:total )?(?:amount )?(?:paid|charged)\b/i],
  [
    'base',
    /^(?:pre[- ]?tip (?:amount|total)|(?:purchase|sale)(?: amount)?|amount(?: before tip)?)\b/i,
  ],
  ['subtotal', /^sub[\s-]*total\b/i],
  ['total', /^(?:(?:grand|final)\s+)?total(?:\s+(?:amount|due))?\b/i],
  [
    'tip',
    /^(?:(?:includes?|included)\s+(?:tip|gratuity)|(?:tip|gratuity)(?:\s+(?:amount|included))?)\b/i,
  ],
  ['tax', /^(?:(?:sales|food|state|local) tax|tax|gst|hst|vat)\b/i],
];

export function parseReceipt(lines, fallbackCurrency) {
  const { currency, moneyAtEnd, moneyOnly, endValue } = receiptMoney(lines, fallbackCurrency);
  const fields = { paid: [], total: [], base: [], subtotal: [], tax: [], tip: [] };
  const purchases = [];
  let tipLine = -1,
    includedTip = false,
    blankTip = false,
    suggestions = false,
    sawSuggestions = false,
    firstSummary = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (
      /\b(?:suggested|recommended|optional|estimated)\s+(?:(?:tip|gratuity)s?|amount)|\b(?:tip|gratuity)\s+(?:guide|suggestions?|options?)\b/i.test(
        line,
      )
    ) {
      suggestions = sawSuggestions = true;
      continue;
    }
    if (suggestions && /^(?:amount paid|total paid|final total|grand total)\b/i.test(line))
      suggestions = false;
    if (suggestions || /^\s*\d+(?:\.\d+)?\s*%/.test(line)) continue;
    const field = labels.find(([, re]) => re.test(line));
    if (!field) {
      const m = moneyAtEnd.exec(line);
      if (m && i < firstSummary && !moneyOnly.test(line)) {
        const title = line
          .slice(0, m.index)
          .replace(/[\s:$€£¥-]+$/, '')
          .trim();
        const cents = endValue(line);
        if (title && cents > 0) purchases.push({ title, amount: decimal(cents), cents });
      }
      continue;
    }
    // "TOTAL SAVINGS", "TIP POLICY" and similar captions are not money fields.
    const [kind, label] = field;
    const tail = line
      .replace(label, '')
      .trim()
      .replace(/^[:=\s]+/, '')
      .trim();
    if (tail && !moneyOnly.test(tail) && !/^[_\s.$-]+$/.test(tail)) {
      if (kind === 'tip' && !/^(?:policy|your|the|is)\b/i.test(tail)) {
        tipLine = i;
        blankTip = true;
      }
      continue;
    }
    const index = i;
    let amount = endValue(line);
    if (amount === null && moneyOnly.test(lines[i + 1]?.trim() || ''))
      amount = endValue(lines[++i]);
    firstSummary = Math.min(firstSummary, index);
    if (kind === 'tip') {
      tipLine = index;
      includedTip ||= /includ/i.test(line);
      if (amount === null) blankTip = true;
    }
    if (amount !== null) fields[kind].push({ index, amount });
  }
  const unique = (rows) => {
    const values = [...new Set(rows.map((r) => r.amount))];
    return values.length === 1 ? values[0] : null;
  };
  const paid = unique(fields.paid);
  const finalRows = fields.total.filter((r) => includedTip || tipLine < 0 || r.index > tipLine);
  const total = paid ?? unique(finalRows);
  const base = unique(fields.base),
    sub = unique(fields.subtotal),
    tax = fields.tax.reduce((n, r) => n + r.amount, 0);
  const tip = unique(fields.tip);
  const prior = includedTip
    ? null
    : unique(fields.total.filter((r) => tipLine >= 0 && r.index < tipLine));
  const beforeTip = base ?? prior ?? (sub === null ? null : sub + tax);
  const ambiguousTip =
    fields.tip.length > 0 &&
    (tip === null ||
      total === null ||
      total < tip ||
      (beforeTip !== null && beforeTip + tip !== total) ||
      (fields.paid.length && paid === null) ||
      (paid !== null && finalRows.some((row) => row.amount !== paid)));
  const unconfirmed =
    ambiguousTip ||
    (blankTip && (paid === null || fields.tip.length > 0)) ||
    (sawSuggestions && !fields.tip.length && paid === null);
  if (total === null && beforeTip === null && !purchases.length && !unconfirmed)
    throw new HttpError(422, '未能读出小票金额，请裁正并拍清金额区域。', 'not_recognized');
  const adjustments = [];
  if (!unconfirmed && tip > 0) adjustments.push({ kind: 'tip', amount: decimal(tip) });
  const before = beforeTip ?? (total === null || unconfirmed ? null : total - (tip || 0));
  const separateTax = tax > 0 && sub !== null && before === sub + tax;
  if (separateTax) adjustments.push({ kind: 'tax', amount: decimal(tax) });
  const itemBase = separateTax ? sub : before;
  let items = [];
  if (itemBase > 0 && (adjustments.length || unconfirmed || purchases.length)) {
    items =
      purchases.length &&
      purchases.length <= 8 &&
      purchases.reduce((n, r) => n + r.cents, 0) === itemBase
        ? purchases.map(({ title, amount }) => ({ title, amount }))
        : [{ title: '消费小计', amount: decimal(itemBase) }];
  }
  return {
    title: '小票消费',
    currency,
    amount: !unconfirmed && total > 0 ? decimal(total) : '',
    items,
    adjustments,
    tipUnconfirmed: unconfirmed,
  };
}

export async function recognizeLocalReceipt({ photo, currency }) {
  if (running >= 2) throw new HttpError(429, '本机正在识别其他小票，请稍后重试。');
  running++;
  try {
    const words = await new Promise((resolve, reject) => {
      const job = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', worker],
        { timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            if (error.code === 21)
              return reject(new HttpError(422, '图片无法解码或尺寸过大，请裁剪后重试。'));
            return reject(new HttpError(503, '本机 OCR 不可用，请确认 Windows 已安装英文 OCR。'));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new HttpError(502, '本机 OCR 未返回识别结果。'));
          }
        },
      );
      job.stdin.on('error', reject);
      job.stdin.end(photo.data);
    });
    return parseReceipt(receiptLines(words), currency);
  } finally {
    running--;
  }
}
