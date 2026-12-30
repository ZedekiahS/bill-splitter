import { randomInt } from 'node:crypto';
import { transaction } from './database.mjs';
import { mailErrorCodes } from './mailer.mjs';
import { email, encode, HttpError, matches, password } from './auth.mjs';

const CODE_MINUTES = 10,
  CODE_ATTEMPTS = 5;
const DELETED_NAME = '已注销用户';

function displayName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 40)
    throw new HttpError(400, '请填写不超过 40 个字的称呼。');
  return value.trim();
}
const newCode = () => String(randomInt(1_000_000)).padStart(6, '0');
const badCode = () => new HttpError(400, '验证码不正确或已过期，请核对或重新获取。', 'bad_code');
const codeValue = (value) => {
  const code = typeof value === 'string' ? value.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, '请输入邮件里的 6 位验证码。', 'bad_code');
  return code;
};
const mailText = {
  verify: {
    zh: (code) => ({
      subject: `${code} 是你的 Bill Splitter 邮箱验证码`,
      text: `你的邮箱验证码是：\n\n${code}\n\n${CODE_MINUTES} 分钟内有效，只能使用一次。请不要把它告诉任何人。\n\n如果这不是你本人的操作，忽略这封邮件即可。`,
    }),
    en: (code) => ({
      subject: `${code} is your Bill Splitter verification code`,
      text: `Your email verification code is:\n\n${code}\n\nIt is valid for ${CODE_MINUTES} minutes and works once. Do not share it with anyone.\n\nIf you did not ask for this, ignore this email.`,
    }),
  },
  reset: {
    zh: (code) => ({
      subject: `${code} 是你的 Bill Splitter 重设密码验证码`,
      text: `你的重设密码验证码是：\n\n${code}\n\n${CODE_MINUTES} 分钟内有效，只能使用一次。请不要把它告诉任何人。\n\n如果你没有申请重设密码，忽略这封邮件即可，你的密码不会改变。`,
    }),
    en: (code) => ({
      subject: `${code} is your Bill Splitter password reset code`,
      text: `Your password reset code is:\n\n${code}\n\nIt is valid for ${CODE_MINUTES} minutes and works once. Do not share it with anyone.\n\nIf you did not ask to reset your password, ignore this email. Your password will not change.`,
    }),
  },
};

// Objects are removed only after the database commit; a failure leaves an
// unreferenced file, which is logged rather than undoing the deletion.
export async function removeObjects(receiptStorage, keys, log) {
  for (const key of keys)
    await receiptStorage
      ?.remove(key)
      .catch((error) => log.warn({ event: 'receipt.remove_failed', message: error.message }));
}

export function accountService(pool, { auth, ledgers, mailer, receiptStorage }) {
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
  // One live code per account and purpose; a new one replaces the old one. Codes are
  // short, so they are stored with the password hash rather than a fast digest.
  async function issue(userId, address, purpose, encoded) {
    await transaction(pool, async (client) => {
      await client.query('SELECT id FROM bs_users WHERE id=$1 FOR UPDATE', [userId]);
      await client.query('DELETE FROM bs_email_tokens WHERE user_id=$1 AND purpose=$2', [
        userId,
        purpose,
      ]);
      await client.query(
        `INSERT INTO bs_email_tokens(token_hash,user_id,purpose,email,expires_at)
         VALUES($1,$2,$3,$4,now()+make_interval(mins => $5))`,
        [encoded, userId, purpose, address, CODE_MINUTES],
      );
    });
  }
  // Runs apply() only for the right code. A wrong try must be committed to count
  // towards the limit, so failure is returned from the transaction, not thrown in it.
  async function redeem(address, purpose, code, apply) {
    const accepted = await transaction(pool, async (client) => {
      const { rows } = await client.query(
        `SELECT token_hash,user_id FROM bs_email_tokens
         WHERE email=$1 AND purpose=$2 AND expires_at>now() AND attempts<$3 FOR UPDATE`,
        [address, purpose, CODE_ATTEMPTS],
      );
      if (!rows[0]) return false;
      const { token_hash: stored, user_id: userId } = rows[0];
      if (!(await matches(code, stored))) {
        await client.query('UPDATE bs_email_tokens SET attempts=attempts+1 WHERE token_hash=$1', [
          stored,
        ]);
        return false;
      }
      await client.query('DELETE FROM bs_email_tokens WHERE token_hash=$1', [stored]);
      await apply(client, userId);
      return true;
    });
    if (!accepted) throw badCode();
  }
  // Guards the inbox, the provider's daily quota and the number of guesses per day.
  async function limitSending(purpose, address) {
    await auth.limit(`${purpose}-cooldown:${address}`, 1, {
      seconds: 60,
      message: '验证码刚发过，请 60 秒后再试。',
    });
    await auth.limit(`${purpose}-daily:${address}`, 10, {
      seconds: 86400,
      message: '这个邮箱今天获取验证码的次数过多，请明天再试。',
    });
  }
  const message = (request, address, purpose, code) => ({
    to: address,
    ...mailText[purpose][request.body?.language === 'en' ? 'en' : 'zh'](code),
  });
  const mailFailed = (request, error) =>
    request.log.warn({ event: 'mail.failed', ...mailErrorCodes(error) }, 'Email was not sent');
  const requireMail = () => {
    if (!mailer.enabled) throw new HttpError(503, '邮件服务尚未配置。', 'mail_disabled');
  };

  return {
    config: () => ({ mail: mailer.enabled }),

    async updateProfile(request) {
      const user = await signedIn(request),
        name = displayName(request.body?.displayName);
      const updatedLedgers = await transaction(pool, async (client) => {
        await client.query('UPDATE bs_users SET display_name=$2 WHERE id=$1', [user.uid, name]);
        return request.body?.syncLedgers === true ? ledgers.renameSelf(client, user, name) : 0;
      });
      return { user: { ...user, displayName: name }, updatedLedgers };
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
      await removeObjects(receiptStorage, plan.objectKeys || [], request.log);
      reply.header('Set-Cookie', auth.cookie('', 0));
      return { ok: true, removed: plan.remove.length, left: plan.leave.length };
    },

    async sendVerification(request) {
      requireMail();
      const user = await signedIn(request);
      if (user.emailVerified) return { ok: true, alreadyVerified: true };
      const address = email(user.email);
      await limitSending('verify', address);
      const code = newCode();
      await issue(user.uid, address, 'verify', await encode(code));
      try {
        await mailer.send(message(request, address, 'verify', code));
      } catch (error) {
        mailFailed(request, error);
        throw new HttpError(502, '邮件没有发送成功，请稍后重试。', 'mail_failed');
      }
      return { ok: true };
    },

    async verifyEmail(request) {
      const user = await signedIn(request);
      if (user.emailVerified) return { ok: true };
      const address = email(user.email);
      await auth.limit('verify-try:' + user.uid, 20);
      await redeem(address, 'verify', codeValue(request.body?.code), (client) =>
        client.query(
          "UPDATE bs_identities SET verified=true WHERE provider='email' AND user_id=$1 AND subject=$2",
          [user.uid, address],
        ),
      );
      return { ok: true };
    },

    async requestReset(request) {
      requireMail();
      await auth.limit('reset-send-ip:' + request.ip, 20);
      const address = email(request.body?.email);
      await limitSending('reset', address);
      // The answer is the same, and takes about as long, whether or not the address
      // has an account: the mail is sent in the background and failures are logged.
      const code = newCode(),
        encoded = await encode(code);
      const { rows } = await pool.query(
        "SELECT user_id FROM bs_identities WHERE provider='email' AND subject=$1",
        [address],
      );
      if (rows[0]) {
        await issue(rows[0].user_id, address, 'reset', encoded);
        mailer
          .send(message(request, address, 'reset', code))
          .catch((error) => mailFailed(request, error));
      }
      return { ok: true };
    },

    async resetPassword(request, reply) {
      await auth.limit('reset-ip:' + request.ip, 20);
      const address = email(request.body?.email),
        code = codeValue(request.body?.code),
        encoded = await encode(password(request.body?.password));
      await redeem(address, 'reset', code, async (client, userId) => {
        // Receiving the code also proves ownership of the address. The old recovery
        // code stops working too: whoever set it up may not own this mailbox.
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
