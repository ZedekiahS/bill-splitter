import { DomainError } from '../public/scripts/domain-error.mjs';
import {
  randomBytes,
  randomUUID,
  createHash,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { transaction } from './database.mjs';
const scrypt = promisify(scryptCallback);
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export class HttpError extends DomainError {
  constructor(status, message, code) {
    super(message, status, code);
    this.name = 'HttpError';
  }
}
const fail = (message, status = 400) => {
  throw new HttpError(status, message);
};
// Existing identities must still match in full for password login and recovery
// codes. This key is never sufficient to authorize sending mail.
function identityKey(value) {
  if (
    typeof value !== 'string' ||
    value.length > 254 ||
    !/^\S+@[^\s@]+\.[^\s@]+$/.test(value.trim())
  )
    fail('请输入有效的邮箱地址。');
  return value.trim().toLowerCase();
}
export function email(value) {
  const address = identityKey(value);
  const [local, domain, ...extra] = address.split('@');
  // One bare mailbox only. No address lists, display names or header syntax.
  if (
    /\p{Cc}/u.test(value) ||
    extra.length ||
    !local.split('.').every((part) => /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_\x60{|}~-]+$/u.test(part)) ||
    !domain
      .split('.')
      .every((label) => /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u.test(label))
  )
    fail('请输入有效的邮箱地址。');
  return address;
}
export function password(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 128)
    fail('密码需为 10–128 个字符。');
  return value;
}
async function derive(value, salt) {
  return scrypt(value, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
}
export async function encode(value) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(value, salt)).toString('hex')}`;
}
export async function matches(value, encoded) {
  const [salt, key] = encoded.split(':');
  const actual = await derive(value, salt);
  return timingSafeEqual(actual, Buffer.from(key, 'hex'));
}
const dummySalt = '00000000000000000000000000000000';
export function authService(
  pool,
  { secure = false, registration = true, registerLimit = 10 } = {},
) {
  const issued = new WeakMap();
  const cookieName = secure ? '__Host-bs_session' : 'bs_session';
  const cookie = (value, age) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  // Browsers use the HttpOnly cookie. Native app shells (Capacitor) cannot share
  // that cookie across origins, so they send the same opaque session token as a
  // bearer credential instead. Both resolve to one row in bs_sessions.
  const bearer = (request) =>
    /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization || '')?.[1] || '';
  const wantsToken = (request) =>
    request.headers['x-bill-splitter-session'] === 'token' || Boolean(bearer(request));
  const token = (request) =>
    bearer(request) ||
    (request.headers.cookie || '')
      .split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1) ||
    '';
  async function limit(key, max, { seconds = 900, message = '尝试次数过多，请稍后再试。' } = {}) {
    const { rows } = await pool.query(
      `INSERT INTO bs_auth_limits(key,count,expires_at) VALUES($1,1,now()+make_interval(secs => $2))
      ON CONFLICT(key) DO UPDATE SET count=CASE WHEN bs_auth_limits.expires_at<now() THEN 1 ELSE bs_auth_limits.count+1 END,
      expires_at=CASE WHEN bs_auth_limits.expires_at<now() THEN now()+make_interval(secs => $2) ELSE bs_auth_limits.expires_at END RETURNING count`,
      [hash(key), seconds],
    );
    if (rows[0].count > max) fail(message, 429);
  }
  async function session(client, userId, reply, request) {
    const raw = randomBytes(32).toString('base64url');
    await client.query(
      "INSERT INTO bs_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '7 days')",
      [hash(raw), userId],
    );
    if (request && wantsToken(request)) issued.set(reply, raw);
    else reply.header('Set-Cookie', cookie(raw, 7 * 86400));
    return raw;
  }
  // Token-mode responses carry the new session in the body instead of a cookie.
  const withToken = (reply, body) =>
    issued.has(reply) ? { ...body, sessionToken: issued.get(reply) } : body;
  return {
    cookie,
    token,
    bearer,
    withToken,
    limit,
    session,
    async recoveryCode(request) {
      const user = await this.current(request);
      if (!user) fail('登录已过期，请重新登录。', 401);
      await limit('recovery-setup:' + user.uid, 10);
      const secret = password(request.body?.password);
      return transaction(pool, async (client) => {
        const { rows } = await client.query(
          "SELECT password_hash FROM bs_identities WHERE provider='email' AND user_id=$1 FOR UPDATE",
          [user.uid],
        );
        if (!rows[0] || !(await matches(secret, rows[0].password_hash)))
          fail('邮箱或密码不正确，请重试。', 401);
        const code = randomBytes(24).toString('base64url');
        await client.query(
          "UPDATE bs_identities SET recovery_hash=$2 WHERE provider='email' AND user_id=$1",
          [user.uid, hash(code)],
        );
        return { code };
      });
    },
    async recover(request, reply) {
      await limit('recovery-ip:' + request.ip, 20);
      const address = identityKey(request.body?.email),
        secret = password(request.body?.password),
        code = request.body?.code;
      await limit('recovery-email:' + address, 10);
      if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code))
        fail('邮箱或恢复码不正确，或恢复码已使用。', 401);
      const encoded = await encode(secret);
      await transaction(pool, async (client) => {
        const { rows } = await client.query(
          "SELECT user_id,recovery_hash FROM bs_identities WHERE provider='email' AND subject=$1 FOR UPDATE",
          [address],
        );
        const identity = rows[0],
          expected = identity?.recovery_hash || hash('invalid');
        if (
          !identity?.recovery_hash ||
          !timingSafeEqual(Buffer.from(hash(code)), Buffer.from(expected))
        )
          fail('邮箱或恢复码不正确，或恢复码已使用。', 401);
        await client.query(
          "UPDATE bs_identities SET password_hash=$2,recovery_hash=NULL WHERE provider='email' AND user_id=$1",
          [identity.user_id, encoded],
        );
        await client.query('DELETE FROM bs_sessions WHERE user_id=$1', [identity.user_id]);
      });
      reply.header('Set-Cookie', cookie('', 0));
      return { ok: true };
    },
    async current(request) {
      const raw = token(request);
      if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
      const { rows } = await pool.query(
        `SELECT u.id AS uid,u.display_name AS "displayName",i.subject AS email,
        coalesce(i.verified,false) AS "emailVerified"
        FROM bs_sessions s JOIN bs_users u ON u.id=s.user_id LEFT JOIN bs_identities i ON i.user_id=u.id AND i.provider='email'
        WHERE s.token_hash=$1 AND s.expires_at>now()`,
        [hash(raw)],
      );
      return rows[0] || null;
    },
    async register(request, reply) {
      if (!registration) fail('暂未开放注册。', 403);
      await limit('register:' + request.ip, registerLimit);
      const body = request.body || {},
        address = email(body.email),
        secret = password(body.password);
      if (
        typeof body.displayName !== 'string' ||
        !body.displayName.trim() ||
        body.displayName.trim().length > 40
      )
        fail('请填写不超过 40 个字的称呼。');
      const user = { uid: randomUUID(), displayName: body.displayName.trim(), email: address },
        encoded = await encode(secret),
        recoveryCode = randomBytes(24).toString('base64url');
      try {
        await transaction(pool, async (client) => {
          await client.query('INSERT INTO bs_users(id,display_name) VALUES($1,$2)', [
            user.uid,
            user.displayName,
          ]);
          await client.query(
            "INSERT INTO bs_identities(provider,subject,user_id,password_hash,recovery_hash) VALUES('email',$1,$2,$3,$4)",
            [address, user.uid, encoded, hash(recoveryCode)],
          );
          await session(client, user.uid, reply, request);
        });
      } catch (error) {
        if (error.code === '23505') fail('这个邮箱已注册，请直接登录。', 409);
        throw error;
      }
      return withToken(reply, { user, recoveryCode });
    },
    async login(request, reply) {
      await limit('login-ip:' + request.ip, 60);
      const body = request.body || {},
        address = identityKey(body.email);
      await limit('login-email:' + address, 20);
      const secret = password(body.password);
      const userId = await transaction(pool, async (client) => {
        const { rows } = await client.query(
          "SELECT user_id,password_hash FROM bs_identities WHERE provider='email' AND subject=$1 FOR UPDATE",
          [address],
        );
        const identity = rows[0];
        const valid = identity
          ? await matches(secret, identity.password_hash)
          : (await derive(secret, dummySalt), false);
        if (!valid) fail('邮箱或密码不正确，请重试。', 401);
        await client.query('DELETE FROM bs_sessions WHERE token_hash=$1', [hash(token(request))]);
        await session(client, identity.user_id, reply, request);
        return identity.user_id;
      });
      const { rows: users } = await pool.query(
        'SELECT id AS uid,display_name AS "displayName" FROM bs_users WHERE id=$1',
        [userId],
      );
      return withToken(reply, { user: { ...users[0], email: address } });
    },
    async logout(request, reply) {
      await pool.query('DELETE FROM bs_sessions WHERE token_hash=$1', [hash(token(request))]);
      reply.header('Set-Cookie', cookie('', 0));
      return { ok: true };
    },
  };
}
