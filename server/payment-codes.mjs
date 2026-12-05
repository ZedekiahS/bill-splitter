// Payment QR codes (WeChat Pay, Alipay, other) that a person uploads once in
// account settings. Members of a ledger they share can see them on the
// settlement page next to "pay X to Y". The app only shows the picture: money
// never passes through it.
import { HttpError } from './auth.mjs';

export const PAYMENT_KINDS = ['wechat', 'alipay', 'other'];
export const MAX_CODE_BYTES = 1024 * 1024;
const NOTE_LENGTH = 60;
const IMAGE_TYPES = [
  ['image/png', (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47],
  ['image/jpeg', (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  [
    'image/webp',
    (b) =>
      b.length > 12 &&
      b.toString('latin1', 0, 4) === 'RIFF' &&
      b.toString('latin1', 8, 12) === 'WEBP',
  ],
];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const memberPattern = /^[A-Za-z0-9_-]{1,64}$/;

export function paymentKind(value) {
  if (!PAYMENT_KINDS.includes(value)) throw new HttpError(400, '请选择收款码类型。');
  return value;
}
// Validates the uploaded picture by its content, not the declared type.
export function paymentImage(data) {
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
    throw new HttpError(400, '请上传 PNG、JPG 或 WebP 格式的收款码图片。');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_CODE_BYTES)
    throw new HttpError(413, '收款码图片不能超过 1 MB，请截图后裁剪再上传。');
  const type = IMAGE_TYPES.find(([, test]) => test(bytes));
  if (!type) throw new HttpError(400, '请上传 PNG、JPG 或 WebP 格式的收款码图片。');
  return { mime: type[0], bytes };
}
function note(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > NOTE_LENGTH)
    throw new HttpError(400, '备注不能超过 60 个字。');
  return value.trim();
}

export function paymentCodeService(pool) {
  async function sharedMember(user, ledgerId, memberId) {
    if (!uuid.test(ledgerId || '') || !memberPattern.test(memberId || ''))
      throw new HttpError(404, '找不到这位成员的收款码。');
    const { rows } = await pool.query('SELECT body FROM bs_ledgers WHERE id=$1', [ledgerId]);
    const ledger = rows[0]?.body.ledgers[ledgerId];
    if (!ledger?.memberUids.includes(user.uid))
      throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
    const members = rows[0].body.members[ledgerId] || {},
      member = Object.hasOwn(members, memberId) ? members[memberId] : null;
    if (!member?.uid || member.departedAt || !ledger.memberUids.includes(member.uid))
      throw new HttpError(404, '找不到这位成员的收款码。');
    return member.uid;
  }
  const list = async (userId) =>
    (
      await pool.query(
        `SELECT kind,note,updated_at AS "updatedAt" FROM bs_payment_codes
         WHERE user_id=$1 ORDER BY array_position($2::text[], kind)`,
        [userId, PAYMENT_KINDS],
      )
    ).rows;

  return {
    async mine(user) {
      return { codes: await list(user.uid) };
    },
    async save(user, body) {
      const kind = paymentKind(body?.kind),
        { mime, bytes } = paymentImage(body?.data);
      await pool.query(
        `INSERT INTO bs_payment_codes(user_id,kind,mime,bytes,note) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (user_id,kind) DO UPDATE SET mime=$3,bytes=$4,note=$5,updated_at=now()`,
        [user.uid, kind, mime, bytes, note(body?.note)],
      );
      return { codes: await list(user.uid) };
    },
    async remove(user, body) {
      await pool.query('DELETE FROM bs_payment_codes WHERE user_id=$1 AND kind=$2', [
        user.uid,
        paymentKind(body?.kind),
      ]);
      return { codes: await list(user.uid) };
    },
    async image(user, kind, { ledgerId, memberId } = {}) {
      const owner = ledgerId ? await sharedMember(user, ledgerId, memberId) : user.uid;
      const { rows } = await pool.query(
        'SELECT mime,bytes FROM bs_payment_codes WHERE user_id=$1 AND kind=$2',
        [owner, paymentKind(kind)],
      );
      if (!rows[0]) throw new HttpError(404, '找不到这位成员的收款码。');
      return rows[0];
    },
    // Which current members of a ledger have uploaded which codes.
    async forLedger(user, ledgerId) {
      if (!uuid.test(ledgerId || '')) throw new HttpError(404, '找不到这个账本。');
      const { rows } = await pool.query('SELECT body FROM bs_ledgers WHERE id=$1', [ledgerId]);
      const ledger = rows[0]?.body.ledgers[ledgerId];
      if (!ledger?.memberUids.includes(user.uid))
        throw new HttpError(403, '暂时没有访问权限。请确认已加入账本，再刷新重试。');
      const byUid = new Map(
        Object.entries(rows[0].body.members[ledgerId] || {})
          .filter(([, m]) => m.uid && !m.departedAt && ledger.memberUids.includes(m.uid))
          .map(([memberId, m]) => [m.uid, memberId]),
      );
      const members = {};
      if (byUid.size) {
        const { rows: codes } = await pool.query(
          `SELECT user_id,kind,note,updated_at AS "updatedAt" FROM bs_payment_codes
           WHERE user_id=ANY($1::uuid[]) ORDER BY array_position($2::text[], kind)`,
          [[...byUid.keys()], PAYMENT_KINDS],
        );
        for (const { user_id: uid, ...code } of codes) (members[byUid.get(uid)] ||= []).push(code);
      }
      return { members };
    },
  };
}
