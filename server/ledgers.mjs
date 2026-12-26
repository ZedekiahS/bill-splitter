import { budgetData, nextBudget } from '../public/scripts/personal-budget.mjs';
import { personalData } from '../public/scripts/expense-analytics.mjs';
import { readFile } from 'node:fs/promises';
import {
  memberBalances,
  remainingFor,
  expenseDebts,
  netExpenseAmount,
} from '../public/scripts/ledger-core.mjs';
import { randomUUID } from 'node:crypto';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { receiptBlob } from '../public/scripts/receipt-files.mjs';
import { transaction } from './database.mjs';
import {
  departedStatements,
  renameOwnMember,
  departureTemplates,
  leaveLedger,
} from '../public/scripts/ledger-membership.mjs';
import { HttpError, hash } from './auth.mjs';
import { readImport, restoreState } from './ledger-import.mjs';
export const uuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
function id(value) {
  if (!uuid(value)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
  return value;
}
function engine(state, user) {
  return createStateStore({
    user,
    read: () => state,
    mutate: (fn) => fn(state, user, new Date().toISOString()),
  });
}
const commandNames = new Set([
  'updateProject',
  'setAnalyticsInclusion',
  'setLedgerTimeZone',
  'setMemberStatus',
  'transferOwnership',
  'leaveLedger',
  'revokeInvite',
  'rejectClaim',
  'setLedgerStatus',
  'renameMember',
  'removeMember',
  'addMember',
  'addMembers',
  'saveParticipantGroup',
  'deleteParticipantGroup',
  'addExpense',
  'addJointExpense',
  'reverseJointExpense',
  'updateExpense',
  'saveTemplate',
  'setTemplateStatus',
  'skipOccurrence',
  'postFxCharge',
  'recordRefund',
  'reverseRefund',
  'recordNetSettlement',
  'addComment',
  'deleteComment',
  'toggleReaction',
  'addIncome',
  'removeIncome',
  'setFamilyBudgets',
  'reverseNetSettlement',
  'withdrawNetSettlement',
  'recordPaymentBatch',
  'reversePaymentBatch',
  'recordPayment',
  'reversePayment',
  'reverseExpense',
  'createInvite',
]);
const empty = () => ({
  ledgers: {},
  members: {},
  expenses: {},
  payments: {},
  templates: {},
  occurrences: {},
  invites: {},
  claims: {},
});
// The membership index also locates a former member's private settlement statement.
const currentMembership = `JOIN bs_memberships m ON m.ledger_id=l.id
  AND (l.body->'ledgers'->(l.id::text)->'memberUids') ? (m.user_id::text)`;

export function ledgerService(pool, { receiptStorage = null } = {}) {
  async function load(client, ledgerId, user, { lock = false, invite = false } = {}) {
    id(ledgerId);
    const { rows } = await client.query(
      `SELECT body FROM bs_ledgers WHERE id=$1${lock ? ' FOR UPDATE' : ''}`,
      [ledgerId],
    );
    if (!rows[0] || (!invite && !rows[0].body.ledgers[ledgerId].memberUids.includes(user.uid)))
      throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
    return rows[0].body;
  }
  async function save(client, ledgerId, state) {
    const savedFiles = new Map();
    for (const expense of Object.values(state.expenses[ledgerId] || {})) {
      const versions = [
        expense,
        ...(expense.history || []).flatMap((event) => [event.before, event.after].filter(Boolean)),
      ];
      for (const version of versions)
        for (let index = 0; index < (version.receipts || []).length; index++) {
          const file = version.receipts[index];
          if (!file.dataUrl && !file.importPath) continue;
          if (file.id && savedFiles.has(file.id)) {
            version.receipts[index] = savedFiles.get(file.id);
            continue;
          }
          const bytes = file.importPath
              ? await readFile(file.importPath)
              : Buffer.from(await receiptBlob(file).arrayBuffer()),
            receiptId = file.id || randomUUID();
          // With object storage the file is uploaded first; a rolled-back
          // transaction can leave an unreferenced object, never a missing one.
          const objectKey = receiptStorage?.key(ledgerId, receiptId) ?? null;
          if (objectKey) await receiptStorage.put(objectKey, bytes, file.type);
          await client.query(
            'INSERT INTO bs_receipts(id,ledger_id,expense_id,name,mime,bytes,object_key) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [
              receiptId,
              ledgerId,
              expense.id ||
                Object.keys(state.expenses[ledgerId]).find(
                  (key) => state.expenses[ledgerId][key] === expense,
                ),
              file.name,
              file.type,
              objectKey ? null : bytes,
              objectKey,
            ],
          );
          const stored = {
            id: receiptId,
            name: file.name,
            type: file.type,
            size: bytes.length,
            url: `/api/ledgers/${ledgerId}/receipts/${receiptId}`,
          };
          version.receipts[index] = stored;
          savedFiles.set(receiptId, stored);
        }
    }
    await client.query(
      'UPDATE bs_ledgers SET body=$2,owner_id=$3,updated_at=now(),revision=revision+1 WHERE id=$1',
      [ledgerId, state, state.ledgers[ledgerId].ownerUid],
    );
    for (const uid of state.ledgers[ledgerId].memberUids)
      await client.query(
        'INSERT INTO bs_memberships(ledger_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [ledgerId, uid],
      );
    for (const token of Object.keys(state.invites))
      await client.query(
        'INSERT INTO bs_invites(id,ledger_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [token, ledgerId],
      );
  }
  async function once(client, user, key, fingerprint, action) {
    id(key);
    // A database advisory lock also serializes the same key across different ledgers.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      user.uid + ':' + key,
    ]);
    const { rows } = await client.query(
      'SELECT fingerprint,result FROM bs_requests WHERE user_id=$1 AND key=$2',
      [user.uid, key],
    );
    if (rows.length) {
      if (rows[0].fingerprint !== fingerprint)
        throw new HttpError(409, '这次操作的内容已改变，请刷新后重试。');
      return rows[0].result;
    }
    const result = (await action()) ?? null;
    await client.query(
      'INSERT INTO bs_requests(user_id,key,fingerprint,result) VALUES($1,$2,$3,$4)',
      [user.uid, key, fingerprint, JSON.stringify(result)],
    );
    return result;
  }
  async function write(user, key, route, body, action) {
    return transaction(pool, (client) =>
      once(client, user, key, hash(JSON.stringify([route, body])), () => action(client)),
    );
  }
  // What each departed account may still look up once this ledger is gone.
  async function closingStatements(client, ledgerId, user, body) {
    if (!body.departures?.[ledgerId]) return [];
    const { rows } = await client.query(
      'SELECT user_id FROM bs_memberships WHERE ledger_id=$1 AND user_id<>$2 ORDER BY user_id',
      [ledgerId, user.uid],
    );
    return rows
      .map(({ user_id: uid }) => ({ uid, statements: departedStatements(body, ledgerId, uid) }))
      .filter(({ statements }) => statements.length);
  }
  const owesDeparted = (closing) =>
    closing.some(({ statements }) => statements.some((s) => s.pay.length || s.receive.length));
  // Deletes a ledger and everything in it; returns stored files to remove after commit.
  async function removeLedger(client, ledgerId, closing) {
    // Former members retain only their own final settlement summary.
    for (const { uid, statements } of closing)
      await client.query(
        `INSERT INTO bs_closed_statements(user_id,ledger_id,statements)
         SELECT user_id,ledger_id,$3::jsonb FROM bs_memberships WHERE user_id=$1 AND ledger_id=$2`,
        [uid, ledgerId, JSON.stringify(statements)],
      );
    const { rows } = await client.query(
      'DELETE FROM bs_receipts WHERE ledger_id=$1 RETURNING object_key',
      [ledgerId],
    );
    for (const table of ['bs_invites', 'bs_statement_links', 'bs_memberships'])
      await client.query(`DELETE FROM ${table} WHERE ledger_id=$1`, [ledgerId]);
    await client.query('DELETE FROM bs_ledgers WHERE id=$1', [ledgerId]);
    return rows.map((row) => row.object_key).filter(Boolean);
  }
  async function inviteLedger(client, token) {
    id(token);
    const { rows } = await client.query('SELECT ledger_id FROM bs_invites WHERE id=$1', [token]);
    if (!rows.length) throw new HttpError(404, '邀请已失效、过期或被认领。');
    return rows[0].ledger_id;
  }
  const budgets = async (user, client = pool) =>
    (
      await client.query(
        'SELECT month,currency,amount_cents::float8 AS "amountCents",version FROM bs_personal_budgets WHERE user_id=$1 ORDER BY month,currency',
        [user.uid],
      )
    ).rows;
  return {
    async savePersonalBudget(user, payload, key) {
      const data = budgetData(payload);
      return write(user, key, 'personal-budget', data, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          user.uid + ':budget:' + data.month + ':' + data.currency,
        ]);
        const current = (await budgets(user, client)).find(
            (b) => b.month === data.month && b.currency === data.currency,
          ),
          next = nextBudget(current, data);
        await client.query(
          'INSERT INTO bs_personal_budgets(user_id,month,currency,amount_cents,version) VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,month,currency) DO UPDATE SET amount_cents=$4,version=$5',
          [user.uid, next.month, next.currency, next.amountCents, next.version],
        );
        return next;
      });
    },
    async previewArchive(user, archive) {
      const { id, state, attachmentCount } = restoreState(archive, user, {
        memberId: archive.data.members?.[0]?.id,
      });
      const snapshot = await engine(state, user).loadLedger(id),
        active = snapshot.expenses.filter((e) => e.status === 'active');
      const dates = snapshot.expenses.map((e) => e.date).sort(),
        balances = memberBalances(snapshot);
      return {
        title: archive.data.ledger.title,
        currency: archive.data.ledger.currency,
        members: archive.data.members.map((m, index) => {
          const current = snapshot.members[index],
            receivable = active
              .flatMap(expenseDebts)
              .filter((d) => d.toMemberId === current.id)
              .reduce((n, d) => n + d.amountCents, 0);
          const payable = active
            .flatMap(expenseDebts)
            .filter((d) => d.fromMemberId === current.id)
            .reduce((n, d) => n + d.amountCents, 0);
          return {
            id: m.id,
            name: m.name,
            receivableCents: receivable,
            payableCents: payable,
            balanceCents: balances.find((b) => b.memberId === current.id).balanceCents,
          };
        }),
        expenseCount: snapshot.expenses.length,
        attachmentCount,
        from: dates[0] || null,
        to: dates.at(-1) || null,
        totalCents: active.reduce((n, e) => n + netExpenseAmount(e), 0),
        outstandingCents: active.flatMap(expenseDebts).reduce((n, d) => n + d.amountCents, 0),
      };
    },
    async previewImport(user, payload) {
      return this.previewArchive(user, await readImport(payload));
    },
    async importUploaded(user, payload, key, acquire) {
      return write(user, key, 'uploaded-import', payload, async (client) => {
        const archive = acquire(),
          { id: ledgerId, state } = restoreState(archive, user, payload);
        await client.query('INSERT INTO bs_ledgers(id,owner_id,body) VALUES($1,$2,$3)', [
          ledgerId,
          user.uid,
          state,
        ]);
        await save(client, ledgerId, state);
        return ledgerId;
      });
    },
    async import(user, payload, key) {
      return write(user, key, 'import', payload, async (client) => {
        const archive = await readImport(payload),
          { id: ledgerId, state } = restoreState(archive, user, payload);
        await client.query('INSERT INTO bs_ledgers(id,owner_id,body) VALUES($1,$2,$3)', [
          ledgerId,
          user.uid,
          state,
        ]);
        await save(client, ledgerId, state);
        return ledgerId;
      });
    },
    async personalConsumption(user) {
      const { rows } = await pool.query(
        `SELECT l.body FROM bs_ledgers l ${currentMembership} WHERE m.user_id=$1`,
        [user.uid],
      );
      const snapshots = await Promise.all(
        rows.map(({ body }) => engine(body, user).loadLedger(Object.keys(body.ledgers)[0])),
      );
      return { ...personalData(snapshots, user.uid), budgets: await budgets(user) };
    },
    async updates(user) {
      const { rows: found } = await pool.query(
        // Payment reports leave the ledger revision alone, so open ones get their own marker.
        `SELECT l.id,l.revision::text AS revision,
         (SELECT md5(string_agg(r.id::text,',' ORDER BY r.id)) FROM bs_statement_responses r
           WHERE r.ledger_id=l.id AND r.status='open') AS notices FROM bs_ledgers l ${currentMembership} WHERE m.user_id=$1 ORDER BY l.id`,
        [user.uid],
      );
      const rows = found.map(({ notices, ...row }) => (notices ? { ...row, notices } : row));
      const privateRows = await budgets(user);
      if (privateRows.length)
        rows.push({ id: 'personal-budgets', revision: JSON.stringify(privateRows) });
      return rows;
    },
    async list(user) {
      const { rows } = await pool.query(
        `SELECT l.id,l.body->'ledgers'->l.id::text AS ledger FROM bs_ledgers l ${currentMembership} WHERE m.user_id=$1 ORDER BY l.updated_at DESC`,
        [user.uid],
      );
      return rows.map((row) => ({ ...row.ledger, id: row.id }));
    },
    // What deleting this account does to each current ledger. A ledger the account
    // owns while other accounts still use it blocks deletion until ownership is
    // handed over; a ledger no other account uses is deleted; any other ledger is
    // left exactly as a member leaving it would.
    async accountDeparture(user, { client = pool, apply = false } = {}) {
      const { rows } = await client.query(
        `SELECT l.id,l.body FROM bs_ledgers l
         WHERE EXISTS (SELECT 1 FROM bs_memberships m WHERE m.ledger_id=l.id AND m.user_id=$1
           AND (l.body->'ledgers'->l.id::text->'memberUids') ? $1::text)
         ${
           apply
             ? `OR EXISTS (SELECT 1 FROM jsonb_each(l.body->'claims') AS inv(token,claims)
           WHERE inv.claims->$1::text->>'status'='pending')`
             : ''
         }
         ORDER BY l.id${apply ? ' FOR UPDATE OF l' : ''}`,
        [user.uid],
      );
      const plan = { blocked: [], remove: [], leave: [] };
      for (const { id: ledgerId, body } of rows) {
        const ledger = body.ledgers[ledgerId],
          others = ledger.memberUids.filter((uid) => uid !== user.uid),
          entry = { id: ledgerId, title: ledger.title };
        if (apply) {
          for (const claims of Object.values(body.claims || {}))
            if (claims[user.uid]?.status === 'pending') delete claims[user.uid];
        }
        if (!ledger.memberUids.includes(user.uid)) {
          if (apply) await save(client, ledgerId, body);
          continue;
        }
        const closing =
          ledger.ownerUid === user.uid && !others.length
            ? await closingStatements(client, ledgerId, user, body)
            : [];
        if (owesDeparted(closing)) {
          plan.blocked.push({ ...entry, reason: 'departed_balance' });
          continue;
        }
        if (ledger.ownerUid === user.uid) plan[others.length ? 'blocked' : 'remove'].push(entry);
        else plan.leave.push(entry);
        if (!apply || plan.blocked.length) continue;
        if (ledger.ownerUid === user.uid) {
          plan.objectKeys = [
            ...(plan.objectKeys || []),
            ...(await removeLedger(client, ledgerId, closing)),
          ];
        } else {
          const memberId = Object.entries(body.members[ledgerId]).find(
            ([, member]) => member.uid === user.uid,
          )?.[0];
          const templates = departureTemplates(
            Object.entries(body.templates[ledgerId] || {}).map(([tid, t]) => ({ ...t, id: tid })),
            memberId,
          );
          const left = leaveLedger(body, ledgerId, user, new Date().toISOString(), templates);
          // A deleted account keeps no private departure statement.
          delete body.departures[ledgerId][left];
          await client.query('DELETE FROM bs_statement_links WHERE ledger_id=$1 AND member_id=$2', [
            ledgerId,
            left,
          ]);
          await client.query('DELETE FROM bs_memberships WHERE ledger_id=$1 AND user_id=$2', [
            ledgerId,
            user.uid,
          ]);
          await save(client, ledgerId, body);
        }
      }
      if (apply && plan.blocked.some((item) => item.reason === 'departed_balance'))
        throw new HttpError(409, '请先结清已退出成员的往来，再注销账号。', 'departed_balance');
      if (apply && plan.blocked.length)
        throw new HttpError(
          409,
          '请先把你管理的共同账本移交给其他成员，再注销账号。',
          'ownership_required',
        );
      return plan;
    },
    // Deletes a ledger that no other account uses. Shared ledgers are archived or handed over.
    async remove(user, ledgerId, body, key) {
      if (body?.confirm !== true) throw new HttpError(400, '请确认删除账本。');
      let objectKeys = [];
      await write(user, key, 'remove:' + ledgerId, body, async (client) => {
        const state = await load(client, ledgerId, user, { lock: true }),
          ledger = state.ledgers[ledgerId];
        if (ledger.ownerUid !== user.uid) throw new HttpError(403, '只有账本管理员可以删除账本。');
        if (ledger.memberUids.some((uid) => uid !== user.uid))
          throw new HttpError(409, '还有其他账号在用这个账本，不能删除。可以改为归档。');
        const closing = await closingStatements(client, ledgerId, user, state);
        if (owesDeparted(closing))
          throw new HttpError(409, '请先结清已退出成员的往来，再删除账本。', 'departed_balance');
        objectKeys = await removeLedger(client, ledgerId, closing);
      });
      return objectKeys;
    },
    // Puts an account's new name on its member row in every active ledger it uses.
    async renameSelf(client, user, name) {
      const { rows } = await client.query(
        `SELECT l.id,l.body FROM bs_ledgers l JOIN bs_memberships m ON m.ledger_id=l.id
         WHERE m.user_id=$1 AND (l.body->'ledgers'->l.id::text->'memberUids') ? $1::text
         ORDER BY l.id FOR UPDATE OF l`,
        [user.uid],
      );
      let updated = 0;
      for (const { id: ledgerId, body } of rows)
        if (renameOwnMember(body, ledgerId, user, name, new Date().toISOString())) {
          await save(client, ledgerId, body);
          updated++;
        }
      return updated;
    },
    async departedStatements(user) {
      const { rows } = await pool.query(
        `SELECT l.id,l.body,NULL::jsonb AS statements FROM bs_ledgers l JOIN bs_memberships m ON m.ledger_id=l.id
         WHERE m.user_id=$1 AND l.body ? 'departures'
         UNION ALL SELECT ledger_id,NULL::jsonb,statements FROM bs_closed_statements WHERE user_id=$1
         ORDER BY id`,
        [user.uid],
      );
      return rows.flatMap(
        ({ id, body, statements }) => statements ?? departedStatements(body, id, user.uid),
      );
    },
    async get(user, ledgerId) {
      const state = await load(pool, ledgerId, user);
      return engine(state, user).loadLedger(ledgerId);
    },
    async create(user, payload, key) {
      return write(user, key, 'create', payload, async (client) => {
        const state = empty(),
          ledgerId = await engine(state, user).createLedger({
            ...payload,
            ownerName: user.displayName,
          });
        await client.query('INSERT INTO bs_ledgers(id,owner_id,body) VALUES($1,$2,$3)', [
          ledgerId,
          user.uid,
          state,
        ]);
        await save(client, ledgerId, state);
        return ledgerId;
      });
    },
    async command(user, ledgerId, body, key) {
      if (!commandNames.has(body?.type) || !Array.isArray(body.args) || body.args.length > 3)
        throw new HttpError(400, '请求内容无效，请刷新后重试。');
      return write(user, key, ledgerId, body, async (client) => {
        const state = await load(client, ledgerId, user, { lock: true });
        const result = await engine(state, user)[body.type](ledgerId, ...body.args);
        if (body.type === 'recordPaymentBatch' || body.type === 'recordPayment') {
          // Both reporting routes and receipts lock this ledger. Match the whole transfer
          // once, even when it was allocated to several expenses or entered manually.
          const payment = body.args[0],
            to = payment.toMemberId || state.expenses[ledgerId][payment.expenseId].payerMemberId,
            report =
              payment.statementResponseId === undefined ? null : id(payment.statementResponseId);
          const receipt = await client.query(
            `UPDATE bs_statement_responses SET status='done',handled_at=now()
             WHERE ledger_id=$1 AND kind='paid' AND status='open'
               AND member_id=$2 AND to_member_id=$3 AND amount_cents=$4
               AND ($5::uuid IS NULL OR id=$5)`,
            [ledgerId, payment.fromMemberId, to, payment.amountCents, report],
          );
          if (report && !receipt.rowCount)
            throw new HttpError(409, '转账申报已处理或金额不符，请刷新后核对。');
          // Legacy links could submit several identical notices. Roll back rather
          // than guessing which of them corresponds to a manual receipt.
          if (receipt.rowCount > 1)
            throw new HttpError(409, '有多条同金额的转账申报，请在结算页逐条核对。');
        }
        if (body.type === 'leaveLedger')
          await client.query('DELETE FROM bs_statement_links WHERE ledger_id=$1 AND member_id=$2', [
            ledgerId,
            result,
          ]);
        await save(client, ledgerId, state);
        return result;
      });
    },
    async invitation(user, token) {
      const ledgerId = await inviteLedger(pool, token),
        state = await load(pool, ledgerId, user, { invite: true });
      return engine(state, user).getInvite(token);
    },
    async previewInvitation(token) {
      const ledgerId = await inviteLedger(pool, token),
        state = await load(pool, ledgerId, null, { invite: true });
      return engine(state, { uid: null }).previewInvite(token);
    },
    async invitationCommand(user, token, body, key) {
      if (!['claim', 'approve'].includes(body?.type))
        throw new HttpError(400, '请求内容无效，请刷新后重试。');
      return write(user, key, token, body, async (client) => {
        // Serialize membership changes with account deletion, before locking the ledger.
        const claimant = body.type === 'approve' ? id(body.uid) : user.uid;
        const active = await client.query(
          'SELECT id FROM bs_users WHERE id=$1 AND deleted_at IS NULL FOR SHARE',
          [claimant],
        );
        if (!active.rowCount) throw new HttpError(409, '申请账号已注销，请重新申请。');
        const ledgerId = await inviteLedger(client, token),
          state = await load(client, ledgerId, user, { invite: true, lock: true }),
          store = engine(state, user);
        const result =
          body.type === 'claim'
            ? await store.claimInvite(token, { displayName: body.displayName })
            : await store.approveClaim(token, id(body.uid));
        await save(client, ledgerId, state);
        return result;
      });
    },
    async receipt(user, ledgerId, receiptId) {
      id(ledgerId);
      id(receiptId);
      const { rows } = await pool.query(
        `SELECT r.name,r.mime,r.bytes,r.object_key FROM bs_receipts r JOIN bs_ledgers l ON l.id=r.ledger_id ${currentMembership} WHERE r.id=$1 AND r.ledger_id=$2 AND m.user_id=$3`,
        [receiptId, ledgerId, user.uid],
      );
      if (!rows.length)
        throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
      const { object_key: objectKey, ...file } = rows[0];
      if (objectKey) {
        if (!receiptStorage)
          throw new Error('Receipt is in object storage, which is not configured.');
        file.bytes = await receiptStorage.get(objectKey);
      }
      return file;
    },
  };
}
