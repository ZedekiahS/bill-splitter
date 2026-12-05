import { randomBytes } from 'node:crypto';
import { transaction } from './database.mjs';
import { email, encode, hash, HttpError, matches, password } from './auth.mjs';

const TOKEN_HOURS = { verify: 48, reset: 1 };
const DELETED_NAME = '已注销用户';

function displayName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 40)
    throw new HttpError(400, '请填写不超过 40 个字的称呼。');
  return value.trim();
}
const tokenValue = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value))
    throw new HttpError(400, '链接无效或已过期，请重新申请。', 'expired');
  return value;
};

export function accountService(pool, { auth, ledgers, mailer, publicBase, receiptStorage }) {
  const signedIn = async (request) => {
    const user = request.user ?? (await auth.current(request));
    if (!user) throw new HttpError(401, '登录已过期，请重新登录。');
    return user;
  };
  async function checkPassword(client, userId, secret) {
    const { rows } = await client.query(
      "SELECT password_hash FROM bs_identities WHERE provider='email' AND user_id=$1 FOR UPDATE",
      [userId],
    );
    if (!rows[0] || !(await matches(password(secret), rows[0].password_hash)))
      throw new HttpError(401, '当前密码不正确，请重试。', 'wrong_password');
  }
  async function issue(client, userId, address, purpose) {
    const raw = randomBytes(32).toString('base64url');
    await client.query('DELETE FROM bs_email_tokens WHERE user_id=$1 AND purpose=$2', [
      userId,
      purpose,
    ]);
    await client.query(
      `INSERT INTO bs_email_tokens(token_hash,user_id,purpose,email,expires_at)
       VALUES($1,$2,$3,$4,now()+make_interval(hours => $5))`,
      [hash(raw), userId, purpose, address, TOKEN_HOURS[purpose]],
    );
    return raw;
  }
  async function consume(client, raw, purpose) {
    const { rows } = await client.query(
      `DELETE FROM bs_email_tokens WHERE token_hash=$1 AND purpose=$2 RETURNING user_id,email,
       expires_at>now() AS live`,
      [hash(tokenValue(raw)), purpose],
    );
    if (!rows[0]?.live) throw new HttpError(400, '链接无效或已过期，请重新申请。', 'expired');
    return rows[0];
  }
  const link = (param, raw) => `${publicBase}/index.html?${param}=${raw}`;
  const requireMail = () => {
    if (!mailer.enabled) throw new HttpError(503, '邮件服务尚未配置。', 'mail_disabled');
  };

  return {
    config: () => ({ mail: mailer.enabled }),

    async updateProfile(request) {
      const user = await signedIn(request),
        name = displayName(request.body?.displayName);
      await pool.query('UPDATE bs_users SET display_name=$2 WHERE id=$1', [user.uid, name]);
      return { user: { ...user, displayName: name } };
    },

    async changePassword(request, reply) {
      const user = await signedIn(request);
      await auth.limit('password-change:' + user.uid, 10);
      const next = password(request.body?.newPassword);
      const encoded = await encode(next);
      await transaction(pool, async (client) => {
        await checkPassword(client, user.uid, request.body?.currentPassword);
        await client.query(
          "UPDATE bs_identities SET password_hash=$2 WHERE provider='email' AND user_id=$1",
          [user.uid, encoded],
        );
        // Every other device signs in again; this one continues with a fresh session.
        await client.query('DELETE FROM bs_sessions WHERE user_id=$1', [user.uid]);
        await auth.session(client, user.uid, reply, request);
      });
      return auth.withToken(reply, { ok: true });
    },

    async signOutEverywhere(request, reply) {
      const user = await signedIn(request);
      await transaction(pool, async (client) => {
        await client.query('DELETE FROM bs_sessions WHERE user_id=$1', [user.uid]);
        await client.query('DELETE FROM bs_push_subscriptions WHERE user_id=$1', [user.uid]);
      });
      reply.header('Set-Cookie', auth.cookie('', 0));
      return { ok: true };
    },

    async exportData(request) {
      const user = await signedIn(request);
      const { rows: budgets } = await pool.query(
        'SELECT month,currency,amount_cents::float8 AS "amountCents",version FROM bs_personal_budgets WHERE user_id=$1 ORDER BY month,currency',
        [user.uid],
      );
      const { rows: account } = await pool.query(
        'SELECT created_at AS "createdAt" FROM bs_users WHERE id=$1',
        [user.uid],
      );
      const { rows: paymentCodes } = await pool.query(
        `SELECT kind,note,mime,translate(encode(bytes,'base64'),E'\n','') AS data,updated_at AS "updatedAt"
         FROM bs_payment_codes WHERE user_id=$1 ORDER BY kind`,
        [user.uid],
      );
      return {
        format: 'bill-splitter-account',
        version: 1,
        exportedAt: new Date().toISOString(),
        account: { ...user, createdAt: account[0]?.createdAt ?? null },
        ledgers: (await ledgers.list(user)).map(({ id, title, currency, ownerUid, status }) => ({
          id,
          title,
          currency,
          role: ownerUid === user.uid ? 'owner' : 'member',
          status: status || 'active',
        })),
        departedStatements: await ledgers.departedStatements(user),
        personalBudgets: budgets,
        paymentCodes,
        note: '每个账本的完整记录和附件请在账本设置中分别导出。',
      };
    },

    async deletionPlan(request) {
      const user = await signedIn(request);
      return ledgers.accountDeparture(user);
    },

    async deleteAccount(request, reply) {
      const user = await signedIn(request);
      await auth.limit('account-delete:' + user.uid, 10);
      if (request.body?.confirm !== true) throw new HttpError(400, '请确认注销账号。');
      const plan = await transaction(pool, async (client) => {
        await checkPassword(client, user.uid, request.body?.password);
        await client.query('SELECT id FROM bs_users WHERE id=$1 FOR UPDATE', [user.uid]);
        const plan = await ledgers.accountDeparture(user, { client, apply: true });
        for (const table of [
          'bs_sessions',
          'bs_identities',
          'bs_personal_budgets',
          'bs_email_tokens',
          'bs_requests',
          'bs_memberships',
          'bs_closed_statements',
          'bs_payment_codes',
          'bs_push_subscriptions',
          'bs_reminder_prefs',
          'bs_reminders_sent',
        ])
          await client.query(`DELETE FROM ${table} WHERE user_id=$1`, [user.uid]);
        // The id stays because shared records still reference it; nothing identifying does.
        await client.query('UPDATE bs_users SET display_name=$2,deleted_at=now() WHERE id=$1', [
          user.uid,
          DELETED_NAME,
        ]);
        return plan;
      });
      // Objects are removed only after the database commit; a failure leaves an
      // unreferenced file, which is logged rather than undoing the deletion.
      for (const key of plan.objectKeys || [])
        await receiptStorage
          ?.remove(key)
          .catch((error) =>
            request.log.warn({ event: 'receipt.remove_failed', message: error.message }),
          );
      reply.header('Set-Cookie', auth.cookie('', 0));
      return { ok: true, removed: plan.remove.length, left: plan.leave.length };
    },

    async sendVerification(request) {
      requireMail();
      const user = await signedIn(request);
      if (user.emailVerified) return { ok: true, alreadyVerified: true };
      await auth.limit('verify-send:' + user.uid, 5);
      const raw = await transaction(pool, (client) =>
        issue(client, user.uid, user.email, 'verify'),
      );
      await mailer.send({
        to: user.email,
        subject: 'Bill Splitter：请验证你的邮箱',
        text: `打开下面的链接，确认这个邮箱属于你（48 小时内有效）：\n\n${link('verify-email', raw)}\n\n如果这不是你本人的操作，忽略这封邮件即可。`,
      });
      return { ok: true };
    },

    async verifyEmail(request) {
      await auth.limit('verify-ip:' + request.ip, 30);
      await transaction(pool, async (client) => {
        const { user_id: userId, email: address } = await consume(
          client,
          request.body?.token,
          'verify',
        );
        await client.query(
          "UPDATE bs_identities SET verified=true WHERE provider='email' AND user_id=$1 AND subject=$2",
          [userId, address],
        );
      });
      return { ok: true };
    },

    async requestReset(request) {
      requireMail();
      await auth.limit('reset-ip:' + request.ip, 20);
      const address = email(request.body?.email);
      await auth.limit('reset-email:' + address, 5);
      const raw = await transaction(pool, async (client) => {
        const { rows } = await client.query(
          "SELECT user_id FROM bs_identities WHERE provider='email' AND subject=$1",
          [address],
        );
        return rows[0] ? issue(client, rows[0].user_id, address, 'reset') : null;
      });
      // The response is the same whether or not the address has an account.
      if (raw)
        await mailer.send({
          to: address,
          subject: 'Bill Splitter：重设密码',
          text: `打开下面的链接设置新密码（1 小时内有效，只能使用一次）：\n\n${link('reset-password', raw)}\n\n如果你没有申请重设密码，忽略这封邮件即可，你的密码不会改变。`,
        });
      return { ok: true };
    },

    async resetPassword(request, reply) {
      await auth.limit('reset-ip:' + request.ip, 20);
      const encoded = await encode(password(request.body?.password));
      await transaction(pool, async (client) => {
        const { user_id: userId, email: address } = await consume(
          client,
          request.body?.token,
          'reset',
        );
        // Receiving the link also proves ownership of the address.
        await client.query(
          "UPDATE bs_identities SET password_hash=$2,verified=true,recovery_hash=NULL WHERE provider='email' AND user_id=$1 AND subject=$3",
          [userId, encoded, address],
        );
        await client.query('DELETE FROM bs_sessions WHERE user_id=$1', [userId]);
      });
      reply.header('Set-Cookie', auth.cookie('', 0));
      return { ok: true };
    },
  };
}
