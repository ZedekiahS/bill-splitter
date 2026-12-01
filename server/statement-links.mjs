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
  app.post('/api/statement/view', { bodyLimit: 1024 }, async (request) => {
    const token = request.body?.token;
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw unavailable();
    const {
      rows: [row],
    } = await pool.query(
      `
      SELECT s.member_id,b.body->'members'->(b.id::text) AS members,
             b.body->'expenses'->(b.id::text) AS expenses,
             b.body->'ledgers'->(b.id::text)->>'currency' AS currency
      FROM bs_statement_links s JOIN bs_ledgers b ON b.id=s.ledger_id
      WHERE token_hash=$1 AND expires_at>now()`,
      [hash(token)],
    );
    if (!row || !Object.hasOwn(row.members, row.member_id)) throw unavailable();
    const summary = {
      name: row.members[row.member_id].name,
      currency: row.currency,
      pay: [],
      receive: [],
    };
    const expenses = Object.entries(row.expenses || {}).map(([id, expense]) => ({
      ...expense,
      id,
    }));
    for (const group of settlementGroups(expenses)) {
      if (group.fromMemberId === row.member_id)
        summary.pay.push({
          name: row.members[group.toMemberId].name,
          amountCents: group.totalCents,
        });
      if (group.toMemberId === row.member_id)
        summary.receive.push({
          name: row.members[group.fromMemberId].name,
          amountCents: group.totalCents,
        });
    }
    return summary;
  });
}
