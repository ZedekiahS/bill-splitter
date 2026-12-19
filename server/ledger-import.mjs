import { fail } from '../public/scripts/domain-error.mjs';
import { projectData } from '../public/scripts/expense-analytics.mjs';
import yauzl from 'yauzl';
import { randomUUID } from 'node:crypto';
import { expenseData, text } from '../public/scripts/ledger-domain.mjs';
import {
  assertCents,
  validateDate,
  originalShares,
  expensePieces,
  effectiveRefunds,
} from '../public/scripts/ledger-core.mjs';
import { refundData } from '../public/scripts/expense-refunds.mjs';
import { normalizeSchedule, occurrenceId } from '../public/scripts/expense-features.mjs';
import { timeZone } from '../public/scripts/ledger-time.mjs';
import { receiptBlob } from '../public/scripts/receipt-files.mjs';
import { checkBackupMetadata, MAX_BACKUP_RECEIPT_BYTES } from './backup-limits.mjs';
import { expenseVersion } from '../public/scripts/expense-history.mjs';
import { commentLimits, reactionEmojis } from '../public/scripts/expense-comments.mjs';
import {
  budgetData,
  familyLimits,
  incomeData,
  requireNoSplits,
} from '../public/scripts/family-ledger.mjs';
const invalid = () => {
  throw fail('账本文件不完整或账目不一致，请使用原始导出文件。');
};
const list = (value, max = Infinity) => {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value;
};
const instant = (value) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) invalid();
  return value;
};
function mapping(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id || map.has(row.id)) invalid();
    map.set(row.id, randomUUID());
  }
  return map;
}
function mapped(map, id, optional = false) {
  if (optional && id == null) return null;
  if (!map.has(id)) invalid();
  return map.get(id);
}
async function unzip(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(fail('无法读取压缩包，请选择完整账本 ZIP。'));
      const files = new Map();
      let size = 0,
        done = false;
      const abort = () => {
        if (done) return;
        done = true;
        zip.close();
        reject(fail('压缩包无效，请选择原始完整账本 ZIP。'));
      };
      zip.on('error', abort);
      zip.on('end', () => {
        if (!done) {
          done = true;
          resolve(files);
        }
      });
      zip.on('entry', (entry) => {
        if (
          files.has(entry.fileName) ||
          entry.fileName.includes('..') ||
          entry.fileName.startsWith('/') ||
          entry.fileName.includes('\\')
        )
          return abort();
        if (entry.fileName === 'ledger.json') {
          try {
            checkBackupMetadata(entry.uncompressedSize);
          } catch {
            return abort();
          }
        } else if (entry.fileName.startsWith('attachments/')) {
          if (entry.uncompressedSize > MAX_BACKUP_RECEIPT_BYTES) return abort();
        } else return zip.readEntry();
        zip.openReadStream(entry, (error, stream) => {
          if (error) return abort();
          const chunks = [];
          stream.on('error', abort);
          stream.on('data', (chunk) => {
            size += chunk.length;
            if (size > 40 * 1024 * 1024) {
              stream.destroy();
              abort();
            } else chunks.push(chunk);
          });
          stream.on('end', () => {
            if (!done) {
              files.set(entry.fileName, Buffer.concat(chunks));
              zip.readEntry();
            }
          });
        });
      });
      zip.readEntry();
    });
  });
}
export async function readImport(payload) {
  if (
    !payload ||
    !['json', 'zip'].includes(payload.format) ||
    typeof payload.content !== 'string' ||
    payload.content.length > 29 * 1024 * 1024
  )
    invalid();
  let bytes,
    files = new Map();
  if (payload.format === 'zip') {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload.content)) invalid();
    bytes = Buffer.from(payload.content, 'base64');
    files = await unzip(bytes);
    bytes = files.get('ledger.json');
  } else bytes = Buffer.from(payload.content, 'utf8');
  checkBackupMetadata(bytes?.length || 0);
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    invalid();
  }
  if (data?.schemaVersion !== 1 || !data.ledger) invalid();
  return { data, files };
}
export function restoreState({ data, files }, user, { memberId, title } = {}) {
  const members = list(data.members),
    expenses = list(data.expenses),
    payments = list(data.payments),
    templates = list(data.templates || []),
    occurrences = list(data.occurrences || []);
  if (!members.length) invalid();
  const memberMap = mapping(members),
    expenseMap = mapping(expenses),
    paymentMap = mapping(payments),
    templateMap = mapping(templates),
    batchMap = new Map();
  const refundMap = mapping(expenses.flatMap((e) => list(e.refunds || [])));
  if (!memberMap.has(memberId)) throw fail('请选择导入账本中代表你自己的成员。');
  const oldUid = members.find((m) => m.id === memberId).uid,
    actor = (uid) =>
      uid && uid === oldUid ? user.uid : uid ? 'imported:' + String(uid).slice(0, 200) : null;
  const id = randomUUID(),
    now = new Date().toISOString(),
    state = {
      ledgers: {},
      members: { [id]: {} },
      expenses: { [id]: {} },
      payments: { [id]: {} },
      templates: { [id]: {} },
      occurrences: { [id]: {} },
      invites: {},
      claims: {},
    };
  const currency = text(data.ledger.currency, '币种', 3);
  if (!/^[A-Z]{3}$/.test(currency)) invalid();
  state.ledgers[id] = {
    title: text(title || data.ledger.title, '账本名称'),
    currency,
    ...projectData(data.ledger),
    projectVersion: 1,
    timeZone: timeZone(data.ledger.timeZone),
    ownerUid: user.uid,
    memberUids: [user.uid],
    createdAt: now,
    status: 'active',
    lastApprovedInviteId: null,
    importedAt: now,
    importedFrom: { ledgerId: String(data.ledger.id), exportedAt: instant(data.exportedAt) },
  };
  for (const m of members)
    state.members[id][memberMap.get(m.id)] = {
      name: text(m.name, '成员名字', 40),
      uid: m.id === memberId ? user.uid : null,
      createdAt: instant(m.createdAt),
      createdByUid: user.uid,
      claimInviteId: null,
      status: m.id === memberId ? 'active' : m.status === 'inactive' ? 'inactive' : 'active',
    };
  state.participantGroups = { [id]: {} };
  const groupNames = new Set();
  for (const group of list(data.participantGroups || [])) {
    const name = text(group.name, '组合名称', 40),
      key = name.toLocaleLowerCase();
    if (groupNames.has(key)) invalid();
    groupNames.add(key);
    const ids = list(group.memberIds, 50).map((old) => mapped(memberMap, old));
    if (new Set(ids).size !== ids.length) invalid();
    state.participantGroups[id][randomUUID()] = {
      name,
      memberIds: ids,
      createdByUid: user.uid,
      createdAt: instant(group.createdAt),
      updatedAt: instant(group.updatedAt),
      version: 1,
    };
  }
  const attachmentMap = new Map();
  function receipts(rows) {
    return list(rows || [], 3).map((file) => {
      const bytes = files.get(file.path);
      if (!bytes) throw fail('导出文件包含附件，请选择带附件的完整 ZIP 账本。');
      if (
        !/^attachments\/[0-9]+\.(png|jpg|webp|pdf)$/.test(file.path) ||
        (bytes.importPath ? bytes.size : bytes.length) !== file.size
      )
        invalid();
      text(file.name, '收据文件名', 120);
      if (bytes.importPath && bytes.type !== file.type) invalid();
      if (!attachmentMap.has(file.path))
        attachmentMap.set(file.path, {
          id: randomUUID(),
          name: file.name,
          type: file.type,
          size: file.size,
          ...(bytes.importPath
            ? { importPath: bytes.importPath }
            : { dataUrl: `data:${file.type};base64,${bytes.toString('base64')}` }),
        });
      const result = attachmentMap.get(file.path);
      if (file.name !== result.name || file.type !== result.type) invalid();
      return { ...result };
    });
  }
  function version(e, postingAmounts) {
    if (e.itemRounding !== undefined && (e.itemRounding !== 'balanced' || !e.items?.length))
      invalid();
    const shares = Object.fromEntries(
      Object.entries(e.shares || {}).map(([key, value]) => [mapped(memberMap, key), value]),
    );
    const items = list(e.items || [], 8).map((row) => ({
      ...row,
      memberIds: list(row.memberIds, 50).map((key) => mapped(memberMap, key)),
    }));
    const payload = {
      title: e.title,
      date: e.date,
      amountCents: e.amountCents,
      payerMemberId: mapped(memberMap, e.payerMemberId),
      shares,
      items,
      adjustments: e.adjustments,
      shareUnits:
        e.shareUnits == null
          ? undefined
          : list(e.shareUnits, 50).map((row) => ({
              memberId: mapped(memberMap, row?.memberId),
              units: row.units,
            })),
      category: e.category,
      note: e.note,
      receipts: receipts(e.receipts),
    };
    const activeMembers = Object.fromEntries(
      Object.entries(state.members[id]).map(([key, m]) => [key, { ...m, status: 'active' }]),
    );
    const result = expenseData(
      { ...payload, fx: e.fx, receipts: [] },
      activeMembers,
      user.uid,
      now,
      { ledgerCurrency: currency, itemBasis: e },
    );
    result.receipts = payload.receipts;
    if (e.fxPosting != null) {
      if (!result.fx || !postingAmounts?.has(e.fxPosting.amountCents)) invalid();
      const memberOrder = list(e.fxPosting.memberOrder, 51).map((key) => mapped(memberMap, key));
      const original = originalShares(result);
      if (
        memberOrder.length !== Object.keys(original).length ||
        new Set(memberOrder).size !== memberOrder.length ||
        memberOrder.some((key) => !Object.hasOwn(original, key))
      )
        invalid();
      result.fxPosting = { amountCents: assertCents(e.fxPosting.amountCents, true), memberOrder };
    }
    if (!['active', 'reversed'].includes(e.status)) invalid();
    result.status = e.status;
    if (e.returned) {
      result.returned = Object.fromEntries(
        Object.entries(e.returned).map(([key, value]) => {
          const member = mapped(memberMap, key);
          if (member === result.payerMemberId || !Object.hasOwn(originalShares(result), member))
            invalid();
          return [member, assertCents(value, true)];
        }),
      );
    }
    // Refund/transfer reversals can legitimately leave a member overpaid. Validate
    // nonnegative totals here; reconcile both directions against the actual journal below.
    result.repaid = Object.fromEntries(
      Object.keys(shares).map((key) => {
        const old = [...memberMap].find(([, value]) => value === key)[0],
          paid = assertCents(e.repaid?.[old] || 0, true);
        if ((key === result.payerMemberId && paid) || (e.status === 'reversed' && paid)) invalid();
        return [key, paid];
      }),
    );
    if (e.refunds) {
      const ids = new Set();
      result.refunds = list(e.refunds).map((r) => {
        const rid = mapped(refundMap, r.id);
        if (ids.has(rid) || !['active', 'reversed'].includes(r.status)) invalid();
        ids.add(rid);
        const benefits = Object.fromEntries(
          Object.entries(r.benefits || {}).map(([key, v]) => [mapped(memberMap, key), v]),
        );
        const basis = { ...result, status: 'active', refunds: [] };
        if (r.postingBasisCents == null) delete basis.fxPosting;
        else {
          if (!result.fxPosting || !postingAmounts.has(r.postingBasisCents)) invalid();
          basis.fxPosting = { ...result.fxPosting, amountCents: assertCents(r.postingBasisCents) };
        }
        const clean = refundData(basis, {
          ...r,
          toMemberId: mapped(memberMap, r.toMemberId),
          benefits,
        });
        const allocations = list(r.allocations, 400).map((row) => ({
          itemIndex: row.itemIndex,
          memberId: mapped(memberMap, row.memberId),
          amountCents: assertCents(row.amountCents),
        }));
        const sums = {},
          keys = new Set(),
          pieces = expensePieces(basis);
        for (const row of allocations) {
          const key = JSON.stringify([row.itemIndex, row.memberId]),
            piece = pieces.find((p) => p.itemIndex === row.itemIndex);
          if (
            keys.has(key) ||
            !piece ||
            row.amountCents > (piece.shares[row.memberId] || 0) ||
            (clean.itemIndex !== null && row.itemIndex !== clean.itemIndex)
          )
            invalid();
          keys.add(key);
          sums[row.memberId] = (sums[row.memberId] || 0) + row.amountCents;
        }
        if (
          Object.keys(sums).some((key) => !Object.hasOwn(benefits, key)) ||
          Object.entries(benefits).some(([key, v]) => (sums[key] || 0) !== v)
        )
          invalid();
        return {
          ...clean,
          id: rid,
          allocations,
          status: r.status,
          createdByUid: actor(r.createdByUid),
          createdAt: instant(r.createdAt),
          ...(r.status === 'reversed'
            ? {
                reversedAt: instant(r.reversedAt),
                reversedByUid: actor(r.reversedByUid),
                reverseReason: text(r.reverseReason, '撤销原因', 300),
              }
            : {}),
        };
      });
      expensePieces(result);
      if (result.status === 'reversed' && effectiveRefunds(result).length) invalid();
    }
    if (
      Object.values(result.returned || {}).some(Boolean) &&
      ((!result.refunds?.length && !result.fxPosting) || result.status === 'reversed')
    )
      invalid();
    return result;
  }
  const batch = (id) => {
    if (!id) return null;
    if (typeof id !== 'string') invalid();
    if (!batchMap.has(id)) batchMap.set(id, randomUUID());
    return batchMap.get(id);
  };
  // Parts of one joint-payer bill share a new id after import.
  const joints = new Map();
  const joint = (value) => {
    if (typeof value?.id !== 'string' || value.id.length > 100) invalid();
    if (!joints.has(value.id)) joints.set(value.id, randomUUID());
    if (
      !Number.isSafeInteger(value.count) ||
      value.count < 2 ||
      value.count > 10 ||
      !Number.isSafeInteger(value.index) ||
      value.index < 0 ||
      value.index >= value.count
    )
      invalid();
    return {
      id: joints.get(value.id),
      index: value.index,
      count: value.count,
      totalCents: assertCents(value.totalCents),
      payers: Object.fromEntries(
        Object.entries(value.payers || {}).map(([key, cents]) => [
          mapped(memberMap, key),
          assertCents(cents),
        ]),
      ),
    };
  };
  for (const e of expenses) {
    const postings = list(e.history || []).filter((event) => event.type === 'fx-posted');
    const postingAmounts = new Set();
    let previous = e.amountCents;
    for (const event of postings) {
      if (
        !e.fx ||
        event.previousCents !== previous ||
        typeof event.reason !== 'string' ||
        !event.reason.trim() ||
        event.reason.length > 300
      )
        invalid();
      previous = assertCents(event.postedCents, true);
      postingAmounts.add(previous);
    }
    if (
      Boolean(e.fxPosting) !== Boolean(postings.length) ||
      (e.fxPosting && previous !== e.fxPosting.amountCents)
    )
      invalid();
    const result = version(e, postingAmounts);
    if (!Number.isSafeInteger(e.version || 1) || (e.version || 1) < 1) invalid();
    Object.assign(result, {
      createdByUid: actor(e.createdByUid),
      createdAt: instant(e.createdAt),
      version: e.version || 1,
      updatedAt: e.updatedAt ? instant(e.updatedAt) : null,
      reversedAt: e.reversedAt ? instant(e.reversedAt) : null,
      lastPaymentId: mapped(paymentMap, e.lastPaymentId, true),
      sourceTemplateId: mapped(templateMap, e.sourceTemplateId, true),
      sourceDate: e.sourceDate ? validateDate(e.sourceDate) : null,
    });
    result.history = list(e.history || []).map((h) => {
      if (
        ![
          'created',
          'updated',
          'payment',
          'payment-reversed',
          'reversed',
          'refund',
          'refund-reversed',
          'fx-posted',
        ].includes(h.type)
      )
        invalid();
      const row = {
        id: randomUUID(),
        type: h.type,
        actorUid: actor(h.actorUid),
        actorName: h.actorName == null ? null : text(h.actorName, '成员名字', 120),
        at: instant(h.at),
      };
      for (const key of ['reason', 'note'])
        if (h[key] != null) {
          if (typeof h[key] !== 'string' || h[key].length > 1000) invalid();
          row[key] = h[key];
        }
      if ((h.type === 'updated' && (!h.before || !h.after)) || (h.before && !h.after)) invalid();
      for (const key of ['before', 'after'])
        if (h[key]) {
          row[key] = expenseVersion(version(h[key], postingAmounts));
          if (
            JSON.stringify(row[key].fx) !== JSON.stringify(result.fx) ||
            (result.fx && row[key].date !== result.date)
          )
            invalid();
        }
      for (const key of ['fromMemberId', 'toMemberId'])
        if (h[key]) row[key] = mapped(memberMap, h[key]);
      if (h.paymentId) row.paymentId = mapped(paymentMap, h.paymentId);
      if (h.batchId) row.batchId = batch(h.batchId);
      if (h.amountCents != null) row.amountCents = assertCents(h.amountCents);
      if (h.netSettlement === true) {
        row.netSettlement = true;
        row.cashCents = assertCents(h.cashCents, true);
      }
      if (h.refundId) {
        if (!e.refunds?.some((r) => r.id === h.refundId)) invalid();
        row.refundId = mapped(refundMap, h.refundId);
      }
      if (h.benefits)
        row.benefits = Object.fromEntries(
          Object.entries(h.benefits).map(([key, v]) => [
            mapped(memberMap, key),
            assertCents(v, true),
          ]),
        );
      if (h.date) row.date = validateDate(h.date);
      if (h.type === 'fx-posted') {
        row.previousCents = h.previousCents;
        row.postedCents = h.postedCents;
      }
      return row;
    });
    if (e.joint) result.joint = joint(e.joint);
    state.expenses[id][expenseMap.get(e.id)] = result;
  }
  for (const p of payments) {
    if (!['payment', 'reversal'].includes(p.type)) invalid();
    state.payments[id][paymentMap.get(p.id)] = {
      expenseId: mapped(expenseMap, p.expenseId),
      fromMemberId: mapped(memberMap, p.fromMemberId),
      toMemberId: mapped(memberMap, p.toMemberId),
      amountCents: assertCents(p.amountCents),
      date: validateDate(p.date),
      note: String(p.note || '').slice(0, 300),
      type: p.type,
      reversesId: mapped(paymentMap, p.reversesId, true),
      reversedBy: mapped(paymentMap, p.reversedBy, true),
      createdByUid: actor(p.createdByUid),
      createdAt: instant(p.createdAt),
      ...(p.batchId ? { batchId: batch(p.batchId) } : {}),
      ...(p.reversesBatchId ? { reversesBatchId: batch(p.reversesBatchId) } : {}),
    };
    if (p.netSettlement !== undefined) {
      if (
        p.netSettlement !== true ||
        !p.batchId ||
        !p.createdByUid ||
        !Array.isArray(p.confirmedByUids) ||
        ![1, 2].includes(p.confirmedByUids.length) ||
        new Set(p.confirmedByUids).size !== p.confirmedByUids.length ||
        !p.confirmedByUids.includes(p.createdByUid) ||
        p.confirmedByUids.some((uid) => typeof uid !== 'string' || !uid)
      )
        invalid();
      const row = state.payments[id][paymentMap.get(p.id)];
      Object.assign(row, {
        netSettlement: true,
        cashCents: assertCents(p.cashCents, true),
        netFromMemberId: mapped(memberMap, p.netFromMemberId),
        confirmedByUids: p.confirmedByUids.map(actor),
      });
      if (
        row.cashCents > row.amountCents ||
        row.fromMemberId === row.toMemberId ||
        ![row.fromMemberId, row.toMemberId].includes(row.netFromMemberId) ||
        (row.fromMemberId !== row.netFromMemberId && row.cashCents !== 0)
      )
        invalid();
    } else if (
      p.cashCents !== undefined ||
      p.netFromMemberId !== undefined ||
      p.confirmedByUids !== undefined
    )
      invalid();
  }
  const paid = new Map(),
    returned = new Map();
  for (const [key, p] of Object.entries(state.payments[id])) {
    if ((p.type === 'payment' && p.reversesId) || (p.type === 'reversal' && p.reversedBy))
      invalid();
    if (p.type === 'reversal') {
      const original = state.payments[id][p.reversesId];
      if (
        !original ||
        original.type !== 'payment' ||
        original.reversedBy !== key ||
        [
          'expenseId',
          'fromMemberId',
          'toMemberId',
          'amountCents',
          'netSettlement',
          'netFromMemberId',
          'cashCents',
        ].some((k) => original[k] !== p[k])
      )
        invalid();
      if (
        p.netSettlement &&
        (p.reversesBatchId !== original.batchId || p.batchId === original.batchId)
      )
        invalid();
    } else if (p.reversedBy) {
      if (
        state.payments[id][p.reversedBy]?.type !== 'reversal' ||
        state.payments[id][p.reversedBy]?.reversesId !== key
      )
        invalid();
    } else {
      const e = state.expenses[id][p.expenseId],
        isReturn = p.fromMemberId === e.payerMemberId,
        member = isReturn ? p.toMemberId : p.fromMemberId;
      if (
        e.status !== 'active' ||
        p.fromMemberId === p.toMemberId ||
        !Object.hasOwn(originalShares(e), member) ||
        (!isReturn && e.payerMemberId !== p.toMemberId) ||
        (isReturn && !e.refunds?.length && !e.fxPosting)
      )
        invalid();
      const token = p.expenseId + ':' + member,
        map = isReturn ? returned : paid;
      map.set(token, (map.get(token) || 0n) + BigInt(p.amountCents));
    }
  }
  for (const [key, e] of Object.entries(state.expenses[id]))
    for (const [member, cents] of Object.entries(e.repaid))
      if (BigInt(cents) !== (paid.get(key + ':' + member) || 0n)) invalid();
  for (const [key, e] of Object.entries(state.expenses[id]))
    for (const member of Object.keys(originalShares(e)))
      if (BigInt(e.returned?.[member] || 0) !== (returned.get(key + ':' + member) || 0n)) invalid();
  // A historical snapshot may include a transfer that was later reversed, so
  // current effective totals are not its upper bound. It must still be backed
  // by transfers actually recorded in that direction for this expense.
  const historicalTransfers = new Map();
  for (const p of Object.values(state.payments[id]))
    if (p.type === 'payment') {
      const key = JSON.stringify([p.expenseId, p.fromMemberId, p.toMemberId]);
      historicalTransfers.set(key, (historicalTransfers.get(key) || 0n) + BigInt(p.amountCents));
    }
  for (const [expenseId, e] of Object.entries(state.expenses[id]))
    for (const h of e.history)
      for (const v of [h.before, h.after].filter(Boolean)) {
        for (const [member, cents] of Object.entries(v.repaid))
          if (
            BigInt(cents) >
            (historicalTransfers.get(JSON.stringify([expenseId, member, v.payerMemberId])) || 0n)
          )
            invalid();
        for (const [member, cents] of Object.entries(v.returned || {}))
          if (
            BigInt(cents) >
            (historicalTransfers.get(JSON.stringify([expenseId, v.payerMemberId, member])) || 0n)
          )
            invalid();
      }
  const groups = new Map();
  for (const p of Object.values(state.payments[id]))
    if (p.batchId) {
      if (!groups.has(p.batchId)) groups.set(p.batchId, []);
      groups.get(p.batchId).push(p);
    }
  for (const entries of groups.values()) {
    const first = entries[0];
    const same = first.netSettlement
      ? [
          'netSettlement',
          'netFromMemberId',
          'type',
          'date',
          'note',
          'reversesBatchId',
          'createdAt',
          'createdByUid',
        ]
      : ['netSettlement', 'fromMemberId', 'toMemberId', 'type', 'date', 'note'];
    if (
      entries.some(
        (p) =>
          same.some((key) => p[key] !== first[key]) ||
          Boolean(p.reversedBy) !== Boolean(first.reversedBy),
      )
    )
      invalid();
    if (!first.netSettlement) continue;
    const from = first.netFromMemberId,
      to = first.fromMemberId === from ? first.toMemberId : first.fromMemberId;
    let forward = 0n,
      reverse = 0n,
      cash = 0n;
    const reversalBatches = new Set();
    for (const p of entries) {
      if (p.fromMemberId === from && p.toMemberId === to) forward += BigInt(p.amountCents);
      else if (p.fromMemberId === to && p.toMemberId === from) reverse += BigInt(p.amountCents);
      else invalid();
      if (JSON.stringify(p.confirmedByUids) !== JSON.stringify(first.confirmedByUids)) invalid();
      cash += BigInt(p.cashCents);
      if (p.reversedBy) reversalBatches.add(state.payments[id][p.reversedBy].batchId);
    }
    if (
      !reverse ||
      forward !== reverse + cash ||
      forward > BigInt(Number.MAX_SAFE_INTEGER) ||
      reversalBatches.size > 1 ||
      new Set(entries.map((p) => p.expenseId)).size !== entries.length
    )
      invalid();
  }
  const documentedNetPayments = new Set();
  for (const [expenseId, e] of Object.entries(state.expenses[id]))
    for (const event of e.history) {
      const p = state.payments[id][event.paymentId];
      if (!event.netSettlement && !p?.netSettlement) continue;
      if (
        !p?.netSettlement ||
        !event.netSettlement ||
        p.expenseId !== expenseId ||
        p.batchId !== event.batchId ||
        p.amountCents !== event.amountCents ||
        p.cashCents !== event.cashCents ||
        p.fromMemberId !== event.fromMemberId ||
        p.toMemberId !== event.toMemberId ||
        event.type !== (p.type === 'payment' ? 'payment' : 'payment-reversed') ||
        documentedNetPayments.has(event.paymentId)
      )
        invalid();
      documentedNetPayments.add(event.paymentId);
    }
  for (const [paymentId, p] of Object.entries(state.payments[id]))
    if (p.netSettlement && !documentedNetPayments.has(paymentId)) invalid();
  for (const template of templates) {
    const record = version({
      ...template,
      date: template.startDate || '2000-01-01',
      status: 'active',
      repaid: {},
      receipts: [],
    });
    const schedule = normalizeSchedule(template);
    if (!['active', 'paused', 'archived'].includes(template.status)) invalid();
    state.templates[id][templateMap.get(template.id)] = {
      title: record.title,
      amountCents: record.amountCents,
      payerMemberId: record.payerMemberId,
      shares: record.shares,
      items: record.items,
      ...(record.itemRounding ? { itemRounding: record.itemRounding } : {}),
      ...(record.shareUnits ? { shareUnits: record.shareUnits } : {}),
      ...(record.adjustments ? { adjustments: record.adjustments } : {}),
      category: record.category,
      note: record.note,
      ...schedule,
      status: template.status,
      createdByUid: user.uid,
      createdAt: instant(template.createdAt),
      updatedAt: instant(template.updatedAt),
    };
  }
  for (const o of occurrences) {
    const templateId = mapped(templateMap, o.templateId),
      date = validateDate(o.date),
      key = occurrenceId(templateId, date);
    if (!['posted', 'skipped'].includes(o.status) || state.occurrences[id][key]) invalid();
    state.occurrences[id][key] = {
      templateId,
      date,
      status: o.status,
      expenseId: mapped(expenseMap, o.expenseId, true),
      createdByUid: actor(o.createdByUid),
      createdAt: instant(o.createdAt),
    };
  }
  const histories = (rows, kind) =>
    list(rows || []).map((row) => {
      const result = { ...row, at: instant(row.at), actorUid: actor(row.actorUid) };
      if (kind === 'name') {
        result.before = text(row.before, '成员名字', 120);
        result.after = text(row.after, '成员名字', 120);
      } else if (kind === 'zone') {
        result.before = timeZone(row.before);
        result.after = timeZone(row.after);
      } else if (!['active', 'inactive', 'archived'].includes(row.status)) invalid();
      return result;
    });
  state.ledgers[id].statusHistory = histories(data.ledger.statusHistory, 'status');
  state.ledgers[id].timeZoneHistory = histories(data.ledger.timeZoneHistory, 'zone');
  state.ledgers[id].status = data.ledger.status === 'archived' ? 'archived' : 'active';
  state.ledgers[id].archivedAt = data.ledger.archivedAt ? instant(data.ledger.archivedAt) : null;
  for (const m of members) {
    state.members[id][memberMap.get(m.id)].nameHistory = histories(m.nameHistory, 'name');
    state.members[id][memberMap.get(m.id)].statusHistory = histories(m.statusHistory, 'status');
  }
  state.comments = { [id]: {} };
  for (const c of list(data.comments || [], 20000)) {
    if (!c || typeof c.text !== 'string' || !c.text.trim() || c.text.length > commentLimits.length)
      invalid();
    state.comments[id][randomUUID()] = {
      expenseId: mapped(expenseMap, c.expenseId),
      memberId: mapped(memberMap, c.memberId),
      text: c.text.trim(),
      createdAt: instant(c.createdAt),
      deletedAt: null,
    };
  }
  state.reactions = { [id]: {} };
  const reactions = data.reactions || {};
  if (typeof reactions !== 'object' || Array.isArray(reactions)) invalid();
  for (const [oldExpense, byEmoji] of Object.entries(reactions)) {
    const expenseId = mapped(expenseMap, oldExpense),
      result = {};
    if (!byEmoji || typeof byEmoji !== 'object') invalid();
    for (const [emoji, ids] of Object.entries(byEmoji)) {
      if (!reactionEmojis.includes(emoji)) invalid();
      const memberIds = [...new Set(list(ids, 50).map((old) => mapped(memberMap, old)))];
      if (memberIds.length) result[emoji] = memberIds;
    }
    if (Object.keys(result).length) state.reactions[id][expenseId] = result;
  }
  // Family ledgers: monthly category budgets and income records.
  state.ledgers[id].familyBudgets = budgetData(data.ledger.familyBudgets || {});
  const incomes = list(data.incomes || [], familyLimits.incomes);
  if (state.ledgers[id].projectType === 'family') requireNoSplits(state, id);
  // Older exports can retain historical income after a project type change.
  state.incomes = { [id]: {} };
  let missingIncomeMembers = 0;
  for (const row of incomes) {
    if (!row || typeof row !== 'object') invalid();
    // Earlier versions allowed a temporary member with income to be removed.
    // Keep that person's records together without assigning an account or access.
    if (!memberMap.has(row.memberId)) {
      if (
        typeof row.memberId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.memberId)
      )
        invalid();
      const restoredId = randomUUID();
      memberMap.set(row.memberId, restoredId);
      state.members[id][restoredId] = {
        name: '已移除的收入成员 ' + ++missingIncomeMembers,
        uid: null,
        status: 'inactive',
        createdAt: instant(row.createdAt),
        createdByUid: user.uid,
        claimInviteId: null,
      };
    }
    state.incomes[id][randomUUID()] = {
      ...incomeData({ ...row, memberId: mapped(memberMap, row.memberId) }, state.members[id]),
      createdByUid: user.uid,
      createdAt: instant(row.createdAt),
    };
  }
  for (const file of attachmentMap.values()) if (file.dataUrl) receiptBlob(file);
  return { id, state, attachmentCount: attachmentMap.size };
}
