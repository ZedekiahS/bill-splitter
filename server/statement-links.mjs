import { consumptionShares } from '../public/scripts/ledger-core.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { hash, HttpError } from './auth.mjs';
import { transaction } from './database.mjs';
import { uuid } from './ledgers.mjs';
import { settlementGroups } from '../public/scripts/settlement-plans.mjs';

const unavailable = () => new HttpError(404, '结算链接无效或已过期。');
const noAccess = () => new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
const noteText = (value) => {
  const note = typeof value === 'string' ? value.trim() : '';
  if (note.length > 200) throw new HttpError(400, '备注不能超过 200 个字。');
  return note;
};
// Checks a reported transfer against what the member still owes that person.
function reportedPayment(groups, fromMemberId, { toMemberId, amountCents }) {
  const group = groups.find((g) => g.fromMemberId === fromMemberId && g.toMemberId === toMemberId);
  if (!group) throw new HttpError(400, '没有需要付给这位成员的款项。');
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > group.totalCents)
    throw new HttpError(400, '转账金额需要大于 0，且不超过待付金额。');
  return { toMemberId: group.toMemberId, amountCents };
}

export function registerStatementLinks(app, pool) {
  const route = '/api/ledgers/:id/statement-links/:member';

  async function manage(request, action) {
    const { id, member } = request.params;
    if (!uuid(id)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    return transaction(pool, async (client) => {
      const {
        rows: [access],
      } = await client.query(
        `
        SELECT owner_id, body->'members'->($1::uuid::text)->($2::text) AS member
        FROM bs_ledgers WHERE id=$1 AND (body->'ledgers'->($1::uuid::text)->'memberUids') ? $3
        FOR UPDATE`,
        [id, member, request.user.uid],
      );
      if (
        !access?.member ||
        access.member.departedAt ||
        (access.owner_id !== request.user.uid && access.member.uid !== request.user.uid)
      ) {
        throw noAccess();
      }
      return action(client, id, member);
    });
  }

  app.get(route, (request) =>
    manage(request, async (client, id, member) => {
      const { rows } = await client.query(
        'SELECT link_id AS id,can_reply AS "canReply",include_details AS "includeDetails",expires_at AS "expiresAt" FROM bs_statement_links WHERE ledger_id=$1 AND member_id=$2 AND expires_at>now()',
        [id, member],
      );
      return { link: rows[0] || null };
    }),
  );
  app.post(route, (request) =>
    manage(request, async (client, id, member) => {
      const token = randomBytes(32).toString('base64url');
      const { rows } = await client.query(
        `
      INSERT INTO bs_statement_links(ledger_id,member_id,link_id,token_hash,can_reply,include_details,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days')
      ON CONFLICT(ledger_id,member_id) DO UPDATE SET link_id=excluded.link_id,
        token_hash=excluded.token_hash,can_reply=excluded.can_reply,include_details=excluded.include_details,expires_at=excluded.expires_at
        WHERE bs_statement_links.expires_at<=now()
      RETURNING link_id AS id,can_reply AS "canReply",include_details AS "includeDetails",expires_at AS "expiresAt"`,
        [
          id,
          member,
          randomUUID(),
          hash(token),
          request.body?.canReply === true,
          request.body?.includeDetails === true,
        ],
      );
      if (!rows.length) throw new HttpError(409, '此成员已有有效链接，请先撤销。');
      return { link: rows[0], token };
    }),
  );
  app.post(route + '/revoke', (request) =>
    manage(request, async (client, id, member) => {
      if (!uuid(request.body?.linkId)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
      await client.query(
        'DELETE FROM bs_statement_links WHERE ledger_id=$1 AND member_id=$2 AND link_id=$3',
        [id, member, request.body.linkId],
      );
      return { ok: true };
    }),
  );
  // Resolves a link token to its ledger, member and current debts.
  async function statement(client, token, { lock = false } = {}) {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw unavailable();
    const {
      rows: [row],
    } = await client.query(
      `
      SELECT s.ledger_id,s.member_id,s.link_id,s.can_reply,s.include_details,b.body->'members'->(b.id::text) AS members,
             b.body->'expenses'->(b.id::text) AS expenses,
             b.body->'ledgers'->(b.id::text)->>'currency' AS currency,
             b.body->'ledgers'->(b.id::text)->>'title' AS title,b.owner_id
      FROM bs_statement_links s JOIN bs_ledgers b ON b.id=s.ledger_id
      WHERE token_hash=$1 AND expires_at>now()${lock ? ' FOR UPDATE OF b' : ''}`,
      [hash(token)],
    );
    if (!row || !Object.hasOwn(row.members, row.member_id)) throw unavailable();
    const expenses = Object.entries(row.expenses || {}).map(([id, expense]) => ({
      ...expense,
      id,
    }));
    const groups = settlementGroups(expenses);
    return { ...row, groups };
  }

  app.post('/api/statement/view', { bodyLimit: 1024 }, async (request) => {
    const row = await statement(pool, request.body?.token);
    const summary = {
      name: row.members[row.member_id].name,
      ledger: row.title,
      owner: Object.values(row.members).find((m) => m.uid === row.owner_id)?.name || '',
      currency: row.currency,
      pay: [],
      receive: [],
    };
    if (row.can_reply) summary.canReply = true;
    for (const group of row.groups) {
      const payable = group.fromMemberId === row.member_id;
      if (!payable && group.toMemberId !== row.member_id) continue;
      const counterparty = payable ? group.toMemberId : group.fromMemberId;
      const entry = { name: row.members[counterparty].name, amountCents: group.totalCents };
      if (row.can_reply && payable) entry.memberId = counterparty;
      if (row.include_details)
        entry.details = group.expenses.map((e) => {
          const refundDue = e.payerMemberId === group.fromMemberId;
          const participant = refundDue ? group.toMemberId : group.fromMemberId;
          return {
            title: e.title,
            date: e.date,
            shareCents: consumptionShares(e)[participant] || 0,
            paidCents: (e.repaid?.[participant] || 0) - (e.returned?.[participant] || 0),
            remainingCents: e.remainingCents,
            refundDue,
          };
        });
      summary[payable ? 'pay' : 'receive'].push(entry);
    }
    if (!row.can_reply) return summary;
    const { rows: responses } = await pool.query(
      `SELECT kind,to_member_id,amount_cents::float8 AS "amountCents",status,created_at AS "createdAt"
       FROM bs_statement_responses WHERE link_id=$1 ORDER BY created_at DESC LIMIT 20`,
      [row.link_id],
    );
    summary.responses = responses.map(({ to_member_id: to, ...rest }) => ({
      ...rest,
      toName: to ? row.members[to]?.name || '' : '',
    }));
    return summary;
  });

  app.post('/api/statement/respond', { bodyLimit: 2048 }, async (request) => {
    const body = request.body || {};
    return transaction(pool, async (client) => {
      const row = await statement(client, body.token, { lock: true });
      if (!row.can_reply) throw new HttpError(403, '此结算链接只允许查看。');
      const note = noteText(body.note);
      const {
        rows: [{ count }],
      } = await client.query(
        "SELECT count(*)::int AS count FROM bs_statement_responses WHERE link_id=$1 AND created_at>now()-interval '1 day'",
        [row.link_id],
      );
      if (count >= 20) throw new HttpError(429, '尝试次数过多，请稍后再试。');
      let toMemberId = null,
        amountCents;
      if (body.kind === 'confirm') {
        amountCents = row.groups
          .filter((g) => g.fromMemberId === row.member_id)
          .reduce((sum, g) => sum + g.totalCents, 0);
        // One open confirmation per link: a new one replaces the previous.
        await client.query(
          "UPDATE bs_statement_responses SET status='dismissed',handled_at=now() WHERE link_id=$1 AND kind='confirm' AND status='open'",
          [row.link_id],
        );
      } else if (body.kind === 'paid') {
        ({ toMemberId, amountCents } = reportedPayment(row.groups, row.member_id, body));
        // A signed-in member and their reply link share the same outstanding report.
        const pending = await client.query(
          `SELECT 1 FROM bs_statement_responses
           WHERE ledger_id=$1 AND member_id=$2 AND to_member_id=$3 AND kind='paid' AND status='open'
           LIMIT 1`,
          [row.ledger_id, row.member_id, toMemberId],
        );
        if (pending.rowCount) throw new HttpError(409, '已经告诉过对方了，请等待确认。');
      } else throw new HttpError(400, '请求内容无效，请刷新后重试。');
      await client.query(
        `INSERT INTO bs_statement_responses(id,ledger_id,member_id,link_id,kind,to_member_id,amount_cents,note)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          randomUUID(),
          row.ledger_id,
          row.member_id,
          row.link_id,
          body.kind,
          toMemberId,
          amountCents,
          note,
        ],
      );
      return { ok: true };
    });
  });

  // Signed-in members see replies addressed to them; the owner sees all.
  // A "paid" notice closes itself once that debt is settled in the ledger.
  // `sent` lists the open payment reports made by (or through a link for) the caller.
  async function responsesFor(client, user, ledgerId) {
    const {
      rows: [ledger],
    } = await client.query(
      `SELECT owner_id,body->'members'->(id::text) AS members,body->'expenses'->(id::text) AS expenses
       FROM bs_ledgers WHERE id=$1 AND (body->'ledgers'->(id::text)->'memberUids') ? $2`,
      [ledgerId, user.uid],
    );
    if (!ledger) throw noAccess();
    const mine = Object.entries(ledger.members || {})
      .filter(([, m]) => m.uid === user.uid)
      .map(([id]) => id);
    const owner = ledger.owner_id === user.uid;
    const { rows } = await client.query(
      `SELECT id,member_id,kind,to_member_id,amount_cents::float8 AS "amountCents",note,
       link_id IS NOT NULL AS "viaLink",created_at AS "createdAt" FROM bs_statement_responses
       WHERE ledger_id=$1 AND status='open' ORDER BY created_at`,
      [ledgerId],
    );
    const groups = settlementGroups(
      Object.entries(ledger.expenses || {}).map(([id, e]) => ({ ...e, id })),
    );
    const settled = [];
    const open = rows.filter((r) => {
      if (
        r.kind === 'paid' &&
        !groups.some((g) => g.fromMemberId === r.member_id && g.toMemberId === r.to_member_id)
      ) {
        settled.push(r.id);
        return false;
      }
      return true;
    });
    const visible = open.filter(
      (r) => owner || (r.kind === 'paid' && mine.includes(r.to_member_id)),
    );
    const sent = open.filter((r) => r.kind === 'paid' && mine.includes(r.member_id));
    if (settled.length)
      await client.query(
        "UPDATE bs_statement_responses SET status='done',handled_at=now() WHERE id=ANY($1::uuid[])",
        [settled],
      );
    return { rows: visible, sent };
  }
  app.get('/api/ledgers/:id/statement-responses', async (request) => {
    if (!uuid(request.params.id)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    const { rows, sent } = await responsesFor(pool, request.user, request.params.id);
    const view = ({ member_id: from, to_member_id: to, ...r }) => ({
      ...r,
      fromMemberId: from,
      toMemberId: to,
    });
    return { responses: rows.map(view), sent: sent.map(view) };
  });
  // A signed-in debtor tells the receiver they have paid. Like a link reply it
  // never changes balances: the receiver confirms by recording the payment.
  app.post('/api/ledgers/:id/statement-responses', { bodyLimit: 2048 }, async (request) => {
    const { id } = request.params,
      body = request.body || {};
    if (!uuid(id)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    const note = noteText(body.note);
    return transaction(pool, async (client) => {
      const {
        rows: [row],
      } = await client.query(
        `SELECT body->'ledgers'->(id::text)->>'status' AS status,
         body->'members'->(id::text) AS members,body->'expenses'->(id::text) AS expenses
         FROM bs_ledgers WHERE id=$1 AND (body->'ledgers'->(id::text)->'memberUids') ? $2
         FOR UPDATE`,
        [id, request.user.uid],
      );
      const memberId = Object.entries(row?.members || {}).find(
        ([, m]) => m.uid === request.user.uid && !m.departedAt,
      )?.[0];
      if (!memberId) throw noAccess();
      if (row.status === 'archived')
        throw new HttpError(409, '账本已归档，请由管理员恢复后再修改。');
      const groups = settlementGroups(
        Object.entries(row.expenses || {}).map(([id, e]) => ({ ...e, id })),
      );
      const { toMemberId, amountCents } = reportedPayment(groups, memberId, body);
      // The receiver confirms one report at a time, so two taps never read as two transfers.
      const {
        rows: [recent],
      } = await client.query(
        `SELECT count(*) FILTER (WHERE status='open' AND to_member_id=$3)::int AS open,
         count(*) FILTER (WHERE link_id IS NULL AND created_at>now()-interval '1 day')::int AS today
         FROM bs_statement_responses WHERE ledger_id=$1 AND member_id=$2 AND kind='paid'`,
        [id, memberId, toMemberId],
      );
      if (recent.open) throw new HttpError(409, '已经告诉过对方了，请等待确认，或先撤回再重填。');
      if (recent.today >= 20) throw new HttpError(429, '尝试次数过多，请稍后再试。');
      await client.query(
        `INSERT INTO bs_statement_responses(id,ledger_id,member_id,kind,to_member_id,amount_cents,note)
         VALUES($1,$2,$3,'paid',$4,$5,$6)`,
        [randomUUID(), id, memberId, toMemberId, amountCents, note],
      );
      return { ok: true };
    });
  });
  app.post('/api/ledgers/:id/statement-responses/:response/close', async (request) => {
    const { id, response } = request.params;
    if (!uuid(id) || !uuid(response)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    const { rows, sent } = await responsesFor(pool, request.user, id);
    if (![...rows, ...sent].some((r) => r.id === response))
      throw new HttpError(404, '这条回复已处理或不存在。');
    await pool.query(
      "UPDATE bs_statement_responses SET status='dismissed',handled_at=now() WHERE id=$1 AND status='open'",
      [response],
    );
    return { ok: true };
  });
}
