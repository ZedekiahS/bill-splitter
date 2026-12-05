// Reminders: pending claims, due recurring bills and debts older than a set
// number of days. A periodic job collects each opted-in person's new items and
// sends one Web Push notification to each of their devices, and optionally an
// email. Web Push needs VAPID keys (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY);
// without them the push channel is off.
import { sendNotification } from 'web-push';
import { HttpError } from './auth.mjs';
import { reminderItems, reminderMessage, reminderText } from '../public/scripts/reminders.mjs';
import { formatMoney } from '../public/scripts/ledger-core.mjs';

const OVERDUE_CHOICES = [0, 3, 7, 14, 30];
const QUIET = { from: 21, to: 9 };
const LOCK_KEY = 0x62735f72; // "bs_r"

export function createPushSender(env = process.env) {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim(),
    privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return { enabled: false, publicKey: '' };
  const vapidDetails = {
    subject: env.VAPID_SUBJECT?.trim() || 'mailto:admin@example.invalid',
    publicKey,
    privateKey,
  };
  return {
    enabled: true,
    publicKey,
    async send(subscription, payload) {
      try {
        await sendNotification(subscription, JSON.stringify(payload), {
          vapidDetails,
          TTL: 24 * 60 * 60,
        });
        return 'sent';
      } catch (error) {
        // 404/410: the browser dropped this subscription.
        if ([404, 410].includes(error.statusCode)) return 'gone';
        throw error;
      }
    },
  };
}

function subscriptionOf(value) {
  const endpoint = value?.endpoint,
    keys = value?.keys;
  if (
    typeof endpoint !== 'string' ||
    endpoint.length > 1000 ||
    !/^https:\/\/[^\s]+$/.test(endpoint) ||
    typeof keys?.p256dh !== 'string' ||
    typeof keys?.auth !== 'string' ||
    !/^[A-Za-z0-9_-]{20,200}$/.test(keys.p256dh) ||
    !/^[A-Za-z0-9_-]{8,100}$/.test(keys.auth)
  )
    throw new HttpError(400, '这台设备暂时无法开启通知，请换个浏览器重试。');
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}
function validZone(zone) {
  if (typeof zone !== 'string' || zone.length > 64) return 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'Asia/Shanghai';
  }
}
export function quietHour(zone, at = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(
      at,
    ),
  );
  return hour >= QUIET.from || hour < QUIET.to;
}

export function reminderService(pool, { ledgers, mailer, push, publicBase, log }) {
  const prefsOf = async (userId) =>
    (
      await pool.query(
        `SELECT email,overdue_days AS "overdueDays",language,time_zone AS "timeZone"
         FROM bs_reminder_prefs WHERE user_id=$1`,
        [userId],
      )
    ).rows[0] || { email: false, overdueDays: 7, language: 'zh', timeZone: 'Asia/Shanghai' };
  async function ensurePrefs(user, body = {}) {
    const language = ['zh', 'en'].includes(body.language) ? body.language : null,
      zone = body.timeZone === undefined ? null : validZone(body.timeZone);
    await pool.query(
      `INSERT INTO bs_reminder_prefs(user_id,language,time_zone)
       VALUES($1,coalesce($2,'zh'),coalesce($3,'Asia/Shanghai'))
       ON CONFLICT (user_id) DO UPDATE SET language=coalesce($2,bs_reminder_prefs.language),
       time_zone=coalesce($3,bs_reminder_prefs.time_zone)`,
      [user.uid, language, zone],
    );
  }
  const subscriptions = async (userId) =>
    (
      await pool.query(
        'SELECT endpoint,p256dh,auth FROM bs_push_subscriptions WHERE user_id=$1 ORDER BY created_at',
        [userId],
      )
    ).rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  async function deliver(user, message, prefs) {
    let pushed = 0;
    if (push.enabled)
      for (const subscription of await subscriptions(user.uid)) {
        const result = await push
          .send(subscription, {
            title: message.title,
            body: message.body,
            tag: message.tag,
            url: message.ledgerId ? `/app.html?ledger=${message.ledgerId}` : '/app.html',
          })
          .catch((error) => {
            log?.warn({ event: 'reminder.push_failed', message: error.message });
            return 'failed';
          });
        if (result === 'gone')
          await pool.query('DELETE FROM bs_push_subscriptions WHERE endpoint=$1', [
            subscription.endpoint,
          ]);
        if (result === 'sent') pushed++;
      }
    let emailed = false;
    if (prefs.email && mailer?.enabled && user.email && user.emailVerified) {
      const text = reminderText(prefs.language);
      await mailer
        .send({
          to: user.email,
          subject: message.title,
          text: `${message.lines.join('\n')}\n\n${text.open}: ${publicBase}/app.html\n\n${text.footer}`,
        })
        .then(
          () => (emailed = true),
          (error) => log?.warn({ event: 'reminder.mail_failed', message: error.message }),
        );
    }
    return { pushed, emailed };
  }

  // Collects and sends one person's new reminders; returns what was sent.
  async function remind(user, prefs, now) {
    const items = [];
    for (const summary of await ledgers.list(user)) {
      if (summary.status === 'archived') continue;
      try {
        const snapshot = await ledgers.get(user, summary.id);
        items.push(...reminderItems(snapshot, user.uid, { now, overdueDays: prefs.overdueDays }));
        // "I have paid" replies sent through a statement link, addressed to this person.
        const { rows: notices } = await pool.query(
          `SELECT id,member_id,to_member_id,amount_cents::float8 AS cents FROM bs_statement_responses
           WHERE ledger_id=$1 AND status='open' AND kind='paid'`,
          [summary.id],
        );
        const name = (id) => snapshot.members.find((m) => m.id === id)?.name || '';
        for (const notice of notices)
          if (snapshot.members.find((m) => m.id === notice.to_member_id)?.uid === user.uid)
            items.push({
              key: `notice:${notice.id}`,
              kind: 'notice',
              ledgerId: summary.id,
              ledgerTitle: snapshot.ledger.title,
              name: name(notice.member_id),
              amount: formatMoney(notice.cents, snapshot.ledger.currency || 'CNY'),
            });
      } catch (error) {
        log?.warn({ event: 'reminder.ledger_failed', message: error.message });
      }
    }
    if (!items.length) return { items: [] };
    const { rows } = await pool.query(
      'SELECT key FROM bs_reminders_sent WHERE user_id=$1 AND key=ANY($2::text[])',
      [user.uid, items.map((i) => i.key)],
    );
    const sent = new Set(rows.map((r) => r.key)),
      fresh = items.filter((i) => !sent.has(i.key));
    if (!fresh.length) return { items: [] };
    const result = await deliver(user, reminderMessage(fresh, prefs.language), prefs);
    if (result.pushed || result.emailed)
      await pool.query(
        `INSERT INTO bs_reminders_sent(user_id,key) SELECT $1,unnest($2::text[])
         ON CONFLICT DO NOTHING`,
        [user.uid, fresh.map((i) => i.key)],
      );
    return { items: fresh, ...result };
  }

  return {
    async config(user) {
      const prefs = await prefsOf(user.uid);
      return {
        push: push.enabled,
        publicKey: push.publicKey,
        mail: Boolean(mailer?.enabled),
        emailVerified: Boolean(user.emailVerified),
        devices: (await subscriptions(user.uid)).length,
        prefs: { email: prefs.email, overdueDays: prefs.overdueDays },
      };
    },
    async subscribe(user, body) {
      if (!push.enabled) throw new HttpError(503, '服务器还没有开启推送通知。', 'push_disabled');
      const subscription = subscriptionOf(body?.subscription);
      await ensurePrefs(user, body);
      // An endpoint belongs to one browser profile; the latest account to sign in there owns it.
      await pool.query(
        `INSERT INTO bs_push_subscriptions(endpoint,user_id,p256dh,auth) VALUES($1,$2,$3,$4)
         ON CONFLICT (endpoint) DO UPDATE SET user_id=$2,p256dh=$3,auth=$4`,
        [subscription.endpoint, user.uid, subscription.keys.p256dh, subscription.keys.auth],
      );
      return this.config(user);
    },
    async unsubscribe(user, body) {
      if (typeof body?.endpoint === 'string')
        await pool.query('DELETE FROM bs_push_subscriptions WHERE endpoint=$1 AND user_id=$2', [
          body.endpoint,
          user.uid,
        ]);
      return this.config(user);
    },
    async savePrefs(user, body) {
      const overdueDays = Number(body?.overdueDays);
      if (!OVERDUE_CHOICES.includes(overdueDays) || typeof body?.email !== 'boolean')
        throw new HttpError(400, '请求内容无效，请刷新后重试。');
      if (body.email && !(mailer?.enabled && user.emailVerified))
        throw new HttpError(400, '请先验证邮箱，再开启邮件提醒。');
      await ensurePrefs(user, body);
      await pool.query('UPDATE bs_reminder_prefs SET email=$2,overdue_days=$3 WHERE user_id=$1', [
        user.uid,
        body.email,
        overdueDays,
      ]);
      return this.config(user);
    },
    async test(user) {
      const prefs = await prefsOf(user.uid),
        text = reminderText(prefs.language);
      const result = await deliver(
        user,
        { title: text.title, body: text.test, lines: [text.test], tag: 'bill-splitter-test' },
        { ...prefs, email: false },
      );
      if (!result.pushed)
        throw new HttpError(409, '没有可以接收通知的设备，请先在这台设备上开启通知。');
      return { ok: true, devices: result.pushed };
    },
    remind,
    // One pass over everyone who opted in. A database advisory lock keeps
    // several server instances from sending the same reminders.
    async run({ now = new Date() } = {}) {
      const client = await pool.connect();
      try {
        const { rows: lock } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [
          LOCK_KEY,
        ]);
        if (!lock[0].ok) return { skipped: true };
        try {
          const { rows: people } = await client.query(
            `SELECT u.id AS uid,u.display_name AS "displayName",i.subject AS email,
             coalesce(i.verified,false) AS "emailVerified",p.email AS "emailOn",
             p.overdue_days AS "overdueDays",p.language,p.time_zone AS "timeZone"
             FROM bs_reminder_prefs p JOIN bs_users u ON u.id=p.user_id
             LEFT JOIN bs_identities i ON i.user_id=u.id AND i.provider='email'
             WHERE u.deleted_at IS NULL AND (p.email OR EXISTS
               (SELECT 1 FROM bs_push_subscriptions s WHERE s.user_id=u.id))`,
          );
          let notified = 0;
          for (const { emailOn, overdueDays, language, timeZone, ...user } of people) {
            if (quietHour(timeZone, now)) continue;
            const result = await remind(
              user,
              { email: emailOn, overdueDays, language, timeZone },
              now,
            ).catch((error) => {
              log?.warn({ event: 'reminder.failed', message: error.message });
              return { items: [] };
            });
            if (result.items.length) notified++;
          }
          return { people: people.length, notified };
        } finally {
          await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
        }
      } finally {
        client.release();
      }
    },
  };
}

export function startReminders(service, log, { intervalMs = 30 * 60 * 1000 } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await service.run();
      if (result.notified) log.info({ event: 'reminder.sent', ...result }, 'Reminders sent');
    } catch (error) {
      log.warn({ event: 'reminder.run_failed', message: error.message }, 'Reminder run failed');
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 60_000),
    timer = setInterval(tick, intervalMs);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
