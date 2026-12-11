import { adjustmentKinds } from './bill-adjustments.mjs';
// One-sentence entry ("昨晚火锅 368 我付的 四个人平分") and receipt recognition
// both end in the same place: a draft that pre-fills the normal expense form,
// which the person checks and saves. Nothing here saves a bill.
//
// parseSentence() is a rule-based parser that works offline and without any AI
// service. toDraft() maps a parsed result (from the rules or from an AI model)
// onto the ledger's members.
import { categories } from './expense-analytics.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const CN_DIGITS = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};
const CATEGORY_WORDS = [
  [
    'food',
    /饭|餐|火锅|烧烤|外卖|奶茶|咖啡|早点|早餐|午餐|晚餐|夜宵|宵夜|聚餐|零食|水果|饮料|酒|吃|meal|dinner|lunch|breakfast|coffee|food/i,
  ],
  [
    'transport',
    /打车|出租|滴滴|地铁|公交|高铁|火车|机票|飞机|油费|加油|停车|过路|车票|uber|taxi|train|flight|fuel|parking/i,
  ],
  ['lodging', /酒店|住宿|民宿|房费|宾馆|hotel|airbnb|hostel/i],
  ['entertainment', /门票|电影|ktv|唱歌|游戏|景区|演出|展览|ticket|movie|museum|concert/i],
  [
    'household',
    /房租|水费|电费|燃气|物业|网费|宽带|日用|纸巾|洗衣|rent|utilities|electricity|internet/i,
  ],
  ['shopping', /超市|购物|淘宝|京东|衣服|鞋|商场|supermarket|grocery|shopping/i],
];

export function guessCategory(text) {
  return CATEGORY_WORDS.find(([, pattern]) => pattern.test(text || ''))?.[0] || 'uncategorized';
}

function chineseNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '十') return 10;
  const [tens, ones] = text.split('十');
  if (text.includes('十')) return (tens ? CN_DIGITS[tens] : 1) * 10 + (ones ? CN_DIGITS[ones] : 0);
  return CN_DIGITS[text];
}

const iso = (time) => new Date(time).toISOString().slice(0, 10);
function relativeDate(text, today) {
  const base = Date.parse(`${today}T00:00:00Z`);
  const shift = [
    [/大前天/, -3],
    [/前天|前晚/, -2],
    [/昨天|昨晚|昨日|yesterday/i, -1],
    [/今天|今晚|今早|today|tonight/i, 0],
  ].find(([pattern]) => pattern.test(text));
  if (shift) return { date: iso(base + shift[1] * DAY_MS), match: text.match(shift[0])[0] };
  const week = /上(?:周|星期|礼拜)([一二三四五六日天])/.exec(text);
  if (week) {
    const target = '一二三四五六'.indexOf(week[1]) + 1 || 7,
      weekday = new Date(base).getUTCDay() || 7;
    return { date: iso(base - (weekday - target + 7) * DAY_MS), match: week[0] };
  }
  // A bare dotted pair (12.30) is an amount. Accept dotted dates with an explicit year.
  const full =
    /(?<![\d.])(?:(\d{4})[年\-/.](\d{1,2})[月\-/.]|(\d{1,2})[月\-/])(\d{1,2})(?!\d)[日号]?/.exec(
      text,
    );
  if (full) {
    const year = full[1] || today.slice(0, 4),
      date = `${year}-${(full[2] || full[3]).padStart(2, '0')}-${full[4].padStart(2, '0')}`;
    if (!Number.isNaN(Date.parse(`${date}T00:00:00Z`)))
      return {
        date: !full[1] && date > today ? `${Number(year) - 1}${date.slice(4)}` : date,
        match: full[0],
      };
  }
  return { date: '', match: '' };
}

// Returns { title, amount, date, payerName, payerIsMe, participantNames,
// everyone, headcount, category } — names are as written, not member ids.
export function parseSentence(input, { today, memberNames = [] } = {}) {
  let text = String(input || '')
    .trim()
    .slice(0, 200);
  const result = {
    title: '',
    amount: '',
    date: '',
    payerName: '',
    payerIsMe: false,
    participantNames: [],
    everyone: false,
    headcount: 0,
    category: 'uncategorized',
  };
  if (!text) return result;
  const remove = (part) => {
    if (part) text = text.replace(part, ' ');
  };

  const when = relativeDate(text, today);
  result.date = when.date;
  remove(when.match);

  const people = /([一二两三四五六七八九十\d]+)\s*(?:个人|个|人|位)/.exec(text);
  if (people) {
    result.headcount = chineseNumber(people[1]) || 0;
    remove(people[0]);
  }
  if (/大家|所有人|全员|全部人|everyone|all of us/i.test(text)) result.everyone = true;
  text = text.replace(/大家|所有人|全员|全部人|everyone|all of us/gi, ' ');
  text = text.replace(/\b(?:AA|aa)(?:制)?\b|平分|均分|平摊|分摊|一起分|split( evenly)?/gi, ' ');

  // "我" always means the speaker, even if a member is literally named that.
  const sorted = [...memberNames]
    .filter((name) => name && name !== '我')
    .sort((a, b) => b.length - a.length);
  const payer =
    /(我|[^\s，,。]{1,12}?)\s*(?:付的|付了|付|垫的|垫付|垫了|买单|结账|请的|出的|paid)/.exec(text);
  if (payer) {
    if (payer[1] === '我' || /^(i|me)$/i.test(payer[1])) result.payerIsMe = true;
    else result.payerName = sorted.find((name) => payer[1].endsWith(name)) || payer[1];
    remove(payer[0]);
  } else if (/\bI paid\b/i.test(text)) {
    result.payerIsMe = true;
    text = text.replace(/\bI paid\b/i, ' ');
  }

  for (const name of sorted)
    if (text.includes(name)) {
      result.participantNames.push(name);
      text = text.split(name).join(' ');
    }
  if (/我们|咱们|\bwe\b/i.test(text)) result.everyone ||= !result.headcount;
  text = text.replace(/[和跟与、,，]+|我们|咱们|\bwe\b|\band\b|\bwith\b/gi, ' ');

  const money = /(?:¥|￥|RMB|CNY)?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|块钱|块|rmb|cny|yuan)?/i.exec(
    text,
  );
  if (money) {
    result.amount = money[1];
    remove(money[0]);
  }
  result.title =
    text
      .replace(/[我的了是在吃花共一共总共合计花了]{1,2}(?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || '';
  result.category = guessCategory(input);
  return result;
}

// Maps a parsed result onto ledger members. For a headcount that does not
// cover everyone, the payer, the current person and named members are chosen,
// and the person finishes the selection in the form.
export function toDraft(parsed, snapshot, uid, { receipt = false } = {}) {
  const members = snapshot.members.filter((m) => m.status !== 'inactive' && !m.departedAt),
    me = members.find((m) => m.uid === uid),
    byName = (name) => {
      const clean = String(name || '')
        .trim()
        .toLowerCase();
      return clean
        ? members.find((m) => m.name.toLowerCase() === clean) ||
            members.find(
              (m) => m.name.toLowerCase().includes(clean) || clean.includes(m.name.toLowerCase()),
            )
        : null;
    };
  const payer = parsed.payerIsMe ? me : byName(parsed.payerName) || me;
  let participants = [];
  if (parsed.everyone || (parsed.headcount && parsed.headcount >= members.length))
    participants = members.map((m) => m.id);
  else {
    const named = (parsed.participantNames || []).map(byName).filter(Boolean);
    participants = [...new Set([me?.id, payer?.id, ...named.map((m) => m.id)].filter(Boolean))];
    if (parsed.headcount && participants.length > parsed.headcount)
      participants = participants.slice(0, parsed.headcount);
    if (!parsed.headcount && !named.length) participants = members.map((m) => m.id);
  }
  const amountCents = receipt && parsed.tipUnconfirmed ? 0 : cents(parsed.amount);
  const items = (parsed.items || [])
    .map((item) => ({
      title: String(item.title || '')
        .trim()
        .slice(0, 100),
      amountCents: cents(item.amount),
    }))
    .filter((item) => item.title && item.amountCents > 0)
    .slice(0, 50)
    .map((item) => ({ ...item, memberIds: participants }));
  const itemsTotal = items.reduce((sum, item) => sum + item.amountCents, 0);
  return {
    title: String(parsed.title || parsed.merchant || '')
      .trim()
      .slice(0, 100),
    amountCents: receipt ? amountCents : amountCents || itemsTotal || 0,
    currency: String(parsed.currency || '')
      .trim()
      .toUpperCase(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '',
    payerMemberId: payer?.id || '',
    participantIds: participants,
    items:
      receipt || (items.length > 1 && (!amountCents || itemsTotal === amountCents)) ? items : [],
    ...(receipt
      ? {
          receipt: true,
          adjustments: receiptAdjustments(parsed),
          tipUnconfirmed: parsed.tipUnconfirmed === true,
        }
      : {}),
    category: Object.hasOwn(categories, parsed.category) ? parsed.category : 'uncategorized',
    headcount: parsed.headcount || 0,
    merchant: parsed.merchant ? String(parsed.merchant).slice(0, 100) : '',
  };
}
function receiptAdjustments(parsed) {
  const amounts = new Map();
  for (const row of parsed.adjustments || []) {
    if (
      !row ||
      !Object.hasOwn(adjustmentKinds, row.kind) ||
      (row.kind === 'tip' && parsed.tipUnconfirmed)
    )
      continue;
    const amount = cents(row.amount);
    if (amount) amounts.set(row.kind, (amounts.get(row.kind) || 0) + amount);
  }
  return [...amounts].map(([kind, amountCents]) => ({
    kind,
    amountCents,
    mode: kind === 'delivery' ? 'equal' : 'proportional',
  }));
}
function cents(value) {
  const match = /^\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(String(value ?? '').replace(/,/g, ''));
  return match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : 0;
}
