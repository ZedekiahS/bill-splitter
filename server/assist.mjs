// Smart entry: turns a sentence or a receipt photo into an expense draft.
// Sentences always work with the built-in rules (public/scripts/quick-entry.mjs).
// With ANTHROPIC_API_KEY set, sentences are read by Claude and receipt photos
// can be recognized too. Results only pre-fill the expense form.
import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from './auth.mjs';
import { recognizeLocalReceipt } from './receipt-ocr.mjs';
import { expenseCurrencies } from '../public/scripts/exchange-rate.mjs';
import { categories } from '../public/scripts/expense-analytics.mjs';
import { calendarDate } from '../public/scripts/ledger-time.mjs';
import { parseSentence, toDraft } from '../public/scripts/quick-entry.mjs';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'merchant',
    'amount',
    'currency',
    'date',
    'payerName',
    'payerIsMe',
    'participantNames',
    'everyone',
    'headcount',
    'category',
    'items',
    'adjustments',
    'tipUnconfirmed',
  ],
  properties: {
    title: {
      type: 'string',
      description: 'Short expense name in the language of the input, e.g. 火锅 or Groceries.',
    },
    merchant: { type: 'string', description: 'Shop or restaurant name, or empty.' },
    amount: {
      type: 'string',
      description: 'Total actually paid as a plain decimal like 368 or 56.50, or empty if unknown.',
    },
    currency: { type: 'string', description: 'ISO 4217 code if shown or stated, else empty.' },
    date: { type: 'string', description: 'YYYY-MM-DD, or empty if unknown.' },
    payerName: {
      type: 'string',
      description:
        'Name of who paid, exactly as one of the member names when possible; empty if it was the speaker or unknown.',
    },
    payerIsMe: { type: 'boolean', description: 'True if the speaker says they paid.' },
    participantNames: {
      type: 'array',
      items: { type: 'string' },
      description: 'Member names who share the cost, besides the speaker.',
    },
    everyone: { type: 'boolean', description: 'True if all members share it.' },
    headcount: { type: 'integer', description: 'Number of people sharing if stated, else 0.' },
    category: { type: 'string', enum: Object.keys(categories) },
    tipUnconfirmed: {
      type: 'boolean',
      description:
        'True only for an unsigned/open tip line or suggested tips without a final paid total.',
    },
    adjustments: {
      type: 'array',
      description:
        'Separately applied whole-bill amounts. Never include taxes already in item prices, suggestions or subtotals. Combine entries of the same kind. For sentences use [].',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'amount'],
        properties: {
          kind: {
            type: 'string',
            enum: ['discount', 'delivery', 'service', 'tax', 'tip', 'other'],
          },
          amount: { type: 'string', description: 'Absolute amount actually deducted or charged.' },
        },
      },
    },
    items: {
      type: 'array',
      description:
        'Purchased items only. Exclude adjustments, subtotals, totals and suggested tips; use line totals before whole-bill adjustments.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'amount'],
        properties: { title: { type: 'string' }, amount: { type: 'string' } },
      },
    },
  },
};

export function createAssistant(env = process.env, { client } = {}) {
  const key = env.ANTHROPIC_API_KEY?.trim();
  const windowsOcr = env.RECEIPT_OCR === 'windows';
  if (windowsOcr && process.platform !== 'win32')
    throw Error('RECEIPT_OCR=windows requires Windows.');
  const receiptOptions = windowsOcr ? { localReceipt: recognizeLocalReceipt } : {};
  if (!key && !client) return { enabled: false, ...receiptOptions };
  const anthropic = client || new Anthropic({ apiKey: key, maxRetries: 1, timeout: 60_000 });
  const model = env.ASSIST_MODEL?.trim() || 'claude-opus-5-5';
  return {
    enabled: true,
    ...receiptOptions,
    async extract({ text, photo, today, memberNames, currency }) {
      const context = `Today is ${today}. Ledger currency: ${currency}. Ledger members: ${memberNames.map((n) => JSON.stringify(n)).join(', ')}. The speaker is one of the members.`;
      const content = photo
        ? [
            { type: 'image', source: { type: 'base64', media_type: photo.mime, data: photo.data } },
            {
              type: 'text',
              text: `${context}\nRead this receipt or payment screenshot and fill in the expense. Use the final paid total including actual tax and gratuity exactly once. Never guess a tip or use suggested percentages. A signed tip or included gratuity is already part of the final total. If the tip is open and no final paid total is known, leave amount empty. Do not count an included service charge again as a tip. Leave payer and participants empty unless written on it.`,
            },
          ]
        : [
            {
              type: 'text',
              text: `${context}\nTurn this note into one shared expense:\n<note>${text}</note>`,
            },
          ];
      const response = await anthropic.beta.messages.create({
        model,
        max_tokens: 4000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
        system:
          'You fill in expense forms for a bill-splitting app. Extract only what the input states or clearly implies; leave fields empty rather than guessing. Amounts are plain decimals without currency symbols or thousands separators.',
        messages: [{ role: 'user', content }],
      });
      if (response.stop_reason === 'refusal')
        throw new HttpError(422, '没能识别这条内容，请手动填写。', 'not_recognized');
      const block = response.content.find((b) => b.type === 'text');
      try {
        return JSON.parse(block?.text || '');
      } catch {
        throw new HttpError(422, '没能识别这条内容，请手动填写。', 'not_recognized');
      }
    },
  };
}

export function assistService({ ledgers, assistant, auth, log }) {
  async function context(user, ledgerId) {
    const snapshot = await ledgers.get(user, ledgerId);
    return {
      snapshot,
      today: calendarDate(snapshot.ledger.timeZone),
      memberNames: snapshot.members
        .filter((m) => m.status !== 'inactive' && !m.departedAt)
        .map((m) => m.name),
      currency: snapshot.ledger.currency,
    };
  }
  const limit = (user) => auth.limit('assist:' + user.uid, 30);
  return {
    config() {
      return {
        ai: assistant.enabled,
        receipts: Boolean(assistant.localReceipt || assistant.enabled),
        ...(assistant.localReceipt ? { receiptProvider: 'windows' } : {}),
      };
    },
    async sentence(user, ledgerId, body) {
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 200)
        throw new HttpError(400, '请用一句话描述这笔账，不超过 200 个字。');
      const ctx = await context(user, ledgerId);
      let parsed,
        source = 'rules';
      if (assistant.enabled) {
        await limit(user);
        try {
          parsed = await assistant.extract({ text, ...ctx });
          source = 'ai';
        } catch (error) {
          log?.warn({ event: 'assist.sentence_failed', message: error.message });
        }
      }
      parsed ||= parseSentence(text, ctx);
      return { source, draft: toDraft(parsed, ctx.snapshot, user.uid) };
    },
    async receipt(user, ledgerId, body) {
      if (!assistant.localReceipt && !assistant.enabled)
        throw new HttpError(503, '服务器还没有开启小票识别。', 'assist_disabled');
      const mime = body?.mime,
        data = body?.data;
      if (
        !PHOTO_TYPES.includes(mime) ||
        typeof data !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
      )
        throw new HttpError(400, '请拍照或选择 JPG、PNG、WebP 图片。');
      if (Buffer.byteLength(data, 'base64') > MAX_PHOTO_BYTES)
        throw new HttpError(413, '图片不能超过 5 MB。');
      const ctx = await context(user, ledgerId);
      await limit(user);
      let parsed;
      try {
        if (assistant.localReceipt) {
          const currency = body.currency ?? ctx.currency;
          if (!expenseCurrencies.includes(currency))
            throw new HttpError(400, '请选择有效的小票币种。');
          parsed = await assistant.localReceipt({ photo: { mime, data }, currency });
        } else parsed = await assistant.extract({ photo: { mime, data }, ...ctx });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        log?.warn({ event: 'assist.receipt_failed', message: error.message });
        throw new HttpError(502, '小票识别暂时不可用，请稍后重试或手动填写。', 'assist_failed');
      }
      const draft = toDraft(parsed, ctx.snapshot, user.uid, { receipt: true });
      return {
        source: assistant.localReceipt ? 'windows-ocr' : 'ai',
        draft,
        currency: parsed.currency || '',
      };
    },
  };
}
