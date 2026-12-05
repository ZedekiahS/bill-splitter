import { randomBytes, randomUUID } from 'node:crypto';
import { hash, HttpError } from './auth.mjs';
import { transaction } from './database.mjs';
import { uuid } from './ledgers.mjs';
import { settlementGroups } from '../public/scripts/settlement-plans.mjs';

const unavailable = () => new HttpError(404, '结算链接无效或已过期。');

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
        throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
      }
      return action(client, id, member);
    });
  }

  app.get(route, (request) =>
    manage(request, async (client, id, member) => {
      const { rows } = await client.query(
        'SELECT link_id AS id,expires_at AS "expiresAt" FROM bs_statement_links WHERE ledger_id=$1 AND member_id=$2 AND expires_at>now()',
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
      INSERT INTO bs_statement_links(ledger_id,member_id,link_id,token_hash,expires_at)
      VALUES($1,$2,$3,$4,now()+interval '7 days')
      ON CONFLICT(ledger_id,member_id) DO UPDATE SET link_id=excluded.link_id,
        token_hash=excluded.token_hash,expires_at=excluded.expires_at
        WHERE bs_statement_links.expires_at<=now()
      RETURNING link_id AS id,expires_at AS "expiresAt"`,
        [id, member, randomUUID(), hash(token)],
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
      SELECT s.ledger_id,s.member_id,s.link_id,b.body->'members'->(b.id::text) AS members,
             b.body->'expenses'->(b.id::text) AS expenses,
             b.body->'ledgers'->(b.id::text)->>'currency' AS currency,
             b.body->'ledgers'->(b.id::text)->>'title' AS title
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
      currency: row.currency,
      pay: [],
      receive: [],
    };
    const payees = [];
    for (const group of row.groups) {
      if (group.fromMemberId === row.member_id) {
        summary.pay.push({
          memberId: group.toMemberId,
          name: row.members[group.toMemberId].name,
          amountCents: group.totalCents,
          paymentCodes: [],
        });
        if (row.members[group.toMemberId].uid) payees.push(row.members[group.toMemberId].uid);
      }
      if (group.toMemberId === row.member_id)
        summary.receive.push({
          name: row.members[group.fromMemberId].name,
          amountCents: group.totalCents,
        });
    }
    if (payees.length) {
      const { rows: codes } = await pool.query(
        'SELECT user_id,kind FROM bs_payment_codes WHERE user_id=ANY($1::uuid[]) ORDER BY kind',
        [payees],
      );
      for (const pay of summary.pay) {
        const uid = row.members[pay.memberId].uid;
        pay.paymentCodes = codes.filter((c) => c.user_id === uid).map((c) => c.kind);
      }
    }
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

  // The person holding the link can see the payment codes of those they owe.
  app.post('/api/statement/payment-code', { bodyLimit: 1024 }, async (request, reply) => {
    const row = await statement(pool, request.body?.token);
    const { memberId, kind } = request.body || {};
    const group = row.groups.find(
      (g) => g.fromMemberId === row.member_id && g.toMemberId === memberId,
    );
    const uid = group && row.members[memberId]?.uid;
    if (!uid || typeof kind !== 'string') throw new HttpError(404, '找不到这位成员的收款码。');
    const { rows } = await pool.query(
      'SELECT mime,bytes FROM bs_payment_codes WHERE user_id=$1 AND kind=$2',
      [uid, kind],
    );
    if (!rows[0]) throw new HttpError(404, '找不到这位成员的收款码。');
    return reply.header('Content-Type', rows[0].mime).send(rows[0].bytes);
  });

  app.post('/api/statement/respond', { bodyLimit: 2048 }, async (request) => {
    const body = request.body || {};
    return transaction(pool, async (client) => {
      const row = await statement(client, body.token, { lock: true });
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (note.length > 200) throw new HttpError(400, '备注不能超过 200 个字。');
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
        const group = row.groups.find(
          (g) => g.fromMemberId === row.member_id && g.toMemberId === body.toMemberId,
        );
        if (!group) throw new HttpError(400, '没有需要付给这位成员的款项。');
        amountCents = body.amountCents;
        if (
          !Number.isSafeInteger(amountCents) ||
          amountCents <= 0 ||
          amountCents > group.totalCents
        )
          throw new HttpError(400, '转账金额需要大于 0，且不超过待付金额。');
        toMemberId = group.toMemberId;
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
  async function responsesFor(client, user, ledgerId) {
    const {
      rows: [ledger],
    } = await client.query(
      `SELECT owner_id,body->'members'->(id::text) AS members,body->'expenses'->(id::text) AS expenses
       FROM bs_ledgers WHERE id=$1 AND (body->'ledgers'->(id::text)->'memberUids') ? $2`,
      [ledgerId, user.uid],
    );
    if (!ledger) throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
    const mine = Object.entries(ledger.members || {})
      .filter(([, m]) => m.uid === user.uid)
      .map(([id]) => id);
    const owner = ledger.owner_id === user.uid;
    const { rows } = await client.query(
      `SELECT id,member_id,kind,to_member_id,amount_cents::float8 AS "amountCents",note,
       created_at AS "createdAt" FROM bs_statement_responses
       WHERE ledger_id=$1 AND status='open' ORDER BY created_at`,
      [ledgerId],
    );
    const groups = settlementGroups(
      Object.entries(ledger.expenses || {}).map(([id, e]) => ({ ...e, id })),
    );
    const settled = [];
    const visible = rows.filter((r) => {
      if (
        r.kind === 'paid' &&
        !groups.some((g) => g.fromMemberId === r.member_id && g.toMemberId === r.to_member_id)
      ) {
        settled.push(r.id);
        return false;
      }
      return owner || (r.kind === 'paid' ? mine.includes(r.to_member_id) : false);
    });
    if (settled.length)
      await client.query(
        "UPDATE bs_statement_responses SET status='done',handled_at=now() WHERE id=ANY($1::uuid[])",
        [settled],
      );
    return { owner, mine, rows: visible };
  }
  app.get('/api/ledgers/:id/statement-responses', async (request) => {
    if (!uuid(request.params.id)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    const { rows } = await responsesFor(pool, request.user, request.params.id);
    return {
      responses: rows.map(({ member_id: from, to_member_id: to, ...r }) => ({
        ...r,
        fromMemberId: from,
        toMemberId: to,
      })),
    };
  });
  app.post('/api/ledgers/:id/statement-responses/:response/close', async (request) => {
    const { id, response } = request.params;
    if (!uuid(id) || !uuid(response)) throw new HttpError(400, '请求内容无效，请刷新后重试。');
    const { rows } = await responsesFor(pool, request.user, id);
    if (!rows.some((r) => r.id === response)) throw new HttpError(404, '这条回复已处理或不存在。');
    await pool.query(
      "UPDATE bs_statement_responses SET status='dismissed',handled_at=now() WHERE id=$1",
      [response],
    );
    return { ok: true };
  });
}
