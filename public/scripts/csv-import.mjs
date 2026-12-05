import { fail } from './domain-error.mjs';
import { guessCategory } from './quick-entry.mjs';
import { categories } from './expense-analytics.mjs';

export const csvLimits = { bytes: 5 * 1024 * 1024, rows: 5000, members: 50 };

// RFC 4180 with a sniffed delimiter (comma, semicolon or tab) and an optional BOM.
export function parseCsv(text) {
  const source = String(text).replace(/^﻿/, '');
  const firstLine = source.slice(0, source.search(/\r?\n|$/));
  const delimiter = [',', ';', '\t'].sort(
    (a, b) => firstLine.split(b).length - firstLine.split(a).length,
  )[0];
  const rows = [];
  let row = [],
    field = '',
    quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((r) => r.map((v) => v.trim())).filter((r) => r.some((v) => v !== ''));
}

function cents(value) {
  let clean = String(value ?? '')
    .replace(/[\s¥$€£]/g, '')
    .replace(/^\((.*)\)$/, '-$1');
  if (/^-?\d+,\d{1,2}$/.test(clean)) clean = clean.replace(',', '.');
  else if (/^-?\d{1,3}(,\d{3})+\.\d{1,2}$/.test(clean)) clean = clean.replaceAll(',', '');
  else if (/^-?\d{1,3}(\.\d{3})+,\d{1,2}$/.test(clean))
    clean = clean.replaceAll('.', '').replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(clean)) return null;
  const negative = clean.startsWith('-'),
    [whole, fraction = ''] = clean.replace('-', '').split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(result)) return null;
  return negative ? -result : result;
}
function date(value) {
  const m = String(value || '').match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const parsed = new Date(iso + 'T00:00:00Z');
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso ? null : iso;
}
const lower = (s) => s.toLowerCase().replace(/\s+/g, ' ');
const genericColumns = {
  date: ['date', '日期'],
  title: ['title', 'description', '描述', '标题', '事项', '名称'],
  amount: ['amount', 'cost', '金额', '总额'],
  payer: ['payer', 'paid by', '付款人', '垫付人', '谁付的'],
  participants: ['participants', 'split', 'for', '参与人', '分摊人', '参与成员'],
  category: ['category', '分类'],
  currency: ['currency', '币种'],
  note: ['note', 'notes', '备注'],
};

export function detectFormat(header) {
  const names = header.map(lower);
  if (['date', 'description', 'category', 'cost', 'currency'].every((n, i) => names[i] === n))
    return 'splitwise';
  const find = (key) => names.findIndex((n) => genericColumns[key].includes(n));
  if (['date', 'title', 'amount', 'payer'].every((key) => find(key) >= 0)) return 'generic';
  return null;
}

// Turns a Splitwise group export or a simple CSV into rows the backup importer can restore.
export function readCsvLedger(text) {
  if (String(text).length > csvLimits.bytes) throw fail('CSV 文件不能超过 5 MB。');
  const rows = parseCsv(text);
  if (rows.length < 2) throw fail('CSV 里没有找到账单。');
  const header = rows[0],
    format = detectFormat(header);
  if (!format)
    throw fail(
      '无法识别这个 CSV。请使用 Splitwise 导出的文件，或包含日期、标题、金额、付款人列的表格。',
    );
  if (rows.length - 1 > csvLimits.rows) throw fail('CSV 最多导入 5000 行。');
  return format === 'splitwise'
    ? splitwiseRows(header, rows.slice(1))
    : genericRows(header, rows.slice(1));
}

function splitwiseRows(header, body) {
  const names = header.slice(5).map((name) => name.slice(0, 40));
  if (names.some((name) => !name) || new Set(names).size !== names.length)
    throw fail('CSV 成员数量无效。');
  if (!names.length || names.length > csvLimits.members) throw fail('CSV 成员数量无效。');
  const bills = [],
    skipped = [];
  body.forEach((row, index) => {
    const line = index + 2;
    if (lower(row[1] || '') === 'total balance' || !row[0]) return;
    const day = date(row[0]),
      cost = cents(row[3]),
      nets = names.map((_, i) => cents(row[5 + i] || '0'));
    if (!day || cost == null || cost <= 0 || nets.some((n) => n == null))
      return skipped.push({ line, reason: '日期或金额无法识别' });
    if (nets.reduce((a, b) => a + b, 0) !== 0)
      return skipped.push({ line, reason: '各成员金额合计不为零' });
    const payment = lower(row[2] || '') === 'payment';
    const credit = nets.filter((n) => n > 0).reduce((sum, n) => sum + n, 0);
    if (!credit || credit > cost)
      return skipped.push({ line, reason: '净额无法还原这笔消费，请手动补录' });
    if (payment && (credit !== cost || nets.filter((n) => n !== 0).length !== 2))
      return skipped.push({ line, reason: '转账双方或金额无法确认，请手动核对' });
    bills.push({
      line,
      date: day,
      title: row[1] || (payment ? '转账' : '账单'),
      currency: (row[4] || '').toUpperCase(),
      category: payment ? 'other' : splitwiseCategory(row[2]) || guessCategory(row[1] || ''),
      payment,
      ...fromNets(cost, Object.fromEntries(names.map((name, i) => [name, nets[i]]))),
    });
  });
  return finish(names, bills, skipped, 'splitwise');
}

// Splitwise stores each member's net effect. One creditor means one payer and exact shares;
// several creditors are rebuilt as balance-equivalent parts.
function fromNets(cost, nets) {
  const creditors = Object.entries(nets).filter(([, v]) => v > 0),
    debtors = Object.entries(nets).filter(([, v]) => v < 0);
  if (creditors.length === 1 && cost - creditors[0][1] >= 0) {
    const [payer, net] = creditors[0],
      shares = Object.fromEntries(debtors.map(([name, v]) => [name, -v]));
    if (cost - net > 0) shares[payer] = cost - net;
    return { parts: [{ payer, amountCents: cost, shares }], approximate: false };
  }
  const parts = [],
    owing = debtors.map(([name, v]) => [name, -v]);
  for (const [payer, credit] of creditors) {
    let left = credit;
    const shares = {};
    for (const debt of owing) {
      if (!left) break;
      const take = Math.min(left, debt[1]);
      if (!take) continue;
      shares[debt[0]] = (shares[debt[0]] || 0) + take;
      debt[1] -= take;
      left -= take;
    }
    parts.push({ payer, amountCents: credit, shares });
  }
  // The net columns omit what each creditor spent on themselves. Distribute
  // that remainder in proportion to their credit, preserving cost and all nets.
  let grossLeft = BigInt(cost),
    creditLeft = BigInt(creditors.reduce((sum, [, n]) => sum + n, 0));
  for (const part of parts) {
    const credit = BigInt(part.amountCents);
    const gross = (grossLeft * credit) / creditLeft;
    const own = Number(gross - credit);
    if (own) part.shares[part.payer] = own;
    part.amountCents = Number(gross);
    grossLeft -= gross;
    creditLeft -= credit;
  }
  return { parts, approximate: true };
}
const splitwiseCategories = {
  food: ['dining out', 'groceries', 'food and drink', 'liquor'],
  lodging: ['rent', 'hotel', 'mortgage'],
  transport: [
    'bicycle',
    'bus/train',
    'car',
    'gas/fuel',
    'parking',
    'plane',
    'taxi',
    'transportation',
  ],
  entertainment: ['games', 'movies', 'music', 'sports', 'entertainment'],
  household: [
    'electricity',
    'heat/gas',
    'water',
    'tv/phone/internet',
    'trash',
    'cleaning',
    'household supplies',
    'utilities',
    'furniture',
    'maintenance',
    'services',
    'pets',
    'home',
  ],
  shopping: ['clothing', 'electronics', 'gifts'],
};
function splitwiseCategory(value) {
  const name = lower(value || '');
  if (!name || name === 'general') return null;
  return (
    Object.entries(splitwiseCategories).find(([, list]) =>
      list.some((entry) => name === entry || name.endsWith(' - ' + entry)),
    )?.[0] || 'other'
  );
}

function genericRows(header, body) {
  const names = header.map(lower),
    col = (key) => names.findIndex((n) => genericColumns[key].includes(n)),
    at = (row, key) => (col(key) >= 0 ? row[col(key)] || '' : '');
  const members = [],
    bills = [],
    skipped = [];
  const member = (name) => {
    const clean = name.trim().slice(0, 40);
    if (clean && !members.includes(clean)) members.push(clean);
    return clean;
  };
  body.forEach((row, index) => {
    const line = index + 2,
      day = date(at(row, 'date')),
      amount = cents(at(row, 'amount')),
      payer = member(at(row, 'payer'));
    if (!day || amount == null || amount <= 0 || !payer)
      return skipped.push({ line, reason: '日期、金额或付款人无法识别' });
    const listed = at(row, 'participants')
      .split(/[;；、|/]+/)
      .map((n) => n.trim())
      .filter(Boolean);
    listed.forEach(member);
    const category = at(row, 'category');
    bills.push({
      line,
      date: day,
      title: at(row, 'title') || '账单',
      currency: at(row, 'currency').toUpperCase(),
      category:
        Object.keys(categories).find((id) => id === category || categories[id] === category) ||
        guessCategory(`${category} ${at(row, 'title')}`),
      note: at(row, 'note').slice(0, 500),
      payment: false,
      payer,
      amount,
      people: listed.map((n) => n.slice(0, 40)),
      approximate: false,
    });
  });
  // Rows without participants are split among everyone named in the file.
  for (const bill of bills) {
    const unique = [...new Set(bill.people.length ? bill.people : members)],
      base = Math.floor(bill.amount / unique.length),
      shares = Object.fromEntries(unique.map((name) => [name, base]));
    let rest = bill.amount - base * unique.length;
    for (const name of unique) if (rest-- > 0) shares[name] += 1;
    bill.parts = [{ payer: bill.payer, amountCents: bill.amount, shares }];
    delete bill.people;
    delete bill.payer;
    delete bill.amount;
  }
  if (members.length > csvLimits.members) throw fail('CSV 成员数量无效。');
  return finish(members, bills, skipped, 'generic');
}

function finish(members, bills, skipped, format) {
  if (!bills.length) throw fail('CSV 里没有可导入的账单。' + (skipped[0]?.reason || ''));
  const counts = new Map();
  for (const bill of bills)
    if (bill.currency) counts.set(bill.currency, (counts.get(bill.currency) || 0) + 1);
  const currency = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || 'CNY';
  if (!/^[A-Z]{3}$/.test(currency)) throw fail('币种应为三位代码，例如 CNY。');
  let kept = bills.filter((bill) => {
    if (!bill.currency || bill.currency === currency) return true;
    skipped.push({
      line: bill.line,
      reason: '币种 {currency} 与账本币种不同',
      params: { currency: bill.currency },
    });
    return false;
  });
  if (format === 'splitwise') kept = matchTransfers(kept, skipped);
  if (!kept.length) throw fail('CSV 里没有可导入的账单。' + (skipped[0]?.reason || ''));
  const used = new Set(
    kept.flatMap((b) => b.parts.flatMap((p) => [p.payer, ...Object.keys(p.shares)])),
  );
  return {
    format,
    currency,
    members: members.filter((name) => used.has(name)),
    bills: kept,
    skipped: skipped.sort((a, b) => a.line - b.line),
    approximateCount: kept.filter((b) => b.approximate).length,
    paymentCount: kept.filter((b) => b.payment).length,
  };
}

// Match transfers to earlier open expenses of the same debtor and creditor.
function matchTransfers(bills, skipped) {
  const debts = new Map(),
    unmatched = new Set();
  for (const bill of [...bills].sort((a, b) => a.date.localeCompare(b.date) || a.line - b.line)) {
    if (!bill.payment) {
      bill.parts.forEach((part, i) => {
        for (const [debtor, amount] of Object.entries(part.shares)) {
          if (debtor === part.payer || !amount) continue;
          const key = JSON.stringify([debtor, part.payer]);
          if (!debts.has(key)) debts.set(key, []);
          debts.get(key).push({ expenseId: `e${bill.line}-${i}`, left: amount });
        }
      });
      continue;
    }
    const { payer: from, shares, amountCents } = bill.parts[0];
    const [to] = Object.keys(shares);
    const debtsForPair = debts.get(JSON.stringify([from, to])) || [];
    if (debtsForPair.reduce((sum, row) => sum + row.left, 0) < amountCents) {
      skipped.push({ line: bill.line, reason: '转账无法匹配此前的欠款，请手动核对' });
      unmatched.add(bill);
      continue;
    }
    bill.allocations = [];
    let left = amountCents;
    for (const row of debtsForPair) {
      if (!left) break;
      const paid = Math.min(left, row.left);
      if (!paid) continue;
      bill.allocations.push({ expenseId: row.expenseId, from, to, amountCents: paid });
      row.left -= paid;
      left -= paid;
    }
  }
  return bills.filter((bill) => !unmatched.has(bill));
}

// Builds a schemaVersion 1 ledger backup so the normal import checks and preview apply.
export function csvBackup(
  parsed,
  { title, now = new Date().toISOString(), timeZone = 'Asia/Shanghai' },
) {
  const ids = new Map(parsed.members.map((name, i) => [name, `m${i + 1}`]));
  const expenses = parsed.bills
    .filter((bill) => !bill.payment)
    .flatMap((bill) =>
      bill.parts.map((part, index) => ({
        id: `e${bill.line}-${index}`,
        title: bill.title.slice(0, 120),
        date: bill.date,
        amountCents: part.amountCents,
        payerMemberId: ids.get(part.payer),
        shares: Object.fromEntries(
          Object.entries(part.shares).map(([name, v]) => [ids.get(name), v]),
        ),
        category: bill.category,
        note: [bill.note, bill.approximate ? '由 CSV 导入，分摊按余额还原' : 'CSV 导入']
          .filter(Boolean)
          .join(' · ')
          .slice(0, 500),
        status: 'active',
        repaid: {},
        receipts: [],
        createdAt: now,
        version: 1,
      })),
    );
  const byId = new Map(expenses.map((expense) => [expense.id, expense]));
  const payments = [];
  for (const bill of parsed.bills.filter((b) => b.payment)) {
    for (const allocation of bill.allocations) {
      const { expenseId, from, to, amountCents } = allocation;
      const expense = byId.get(expenseId),
        fromMemberId = ids.get(from);
      expense.repaid[fromMemberId] = (expense.repaid[fromMemberId] || 0) + amountCents;
      payments.push({
        id: `p${bill.line}-${expenseId}`,
        type: 'payment',
        expenseId,
        fromMemberId,
        toMemberId: ids.get(to),
        amountCents,
        date: bill.date,
        note: bill.title,
        createdAt: now,
      });
    }
  }
  return {
    schemaVersion: 1,
    exportedAt: now,
    ledger: {
      id: 'csv-import',
      title: String(title || '导入的账本').slice(0, 120),
      currency: parsed.currency,
      createdAt: now,
      timeZone,
      projectType: 'general',
      activityStatus: 'ongoing',
    },
    members: parsed.members.map((name) => ({
      id: ids.get(name),
      name,
      uid: null,
      createdAt: now,
      status: 'active',
    })),
    expenses,
    payments,
    participantGroups: [],
    templates: [],
    occurrences: [],
  };
}
