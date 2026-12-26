import { fail } from './domain-error.mjs';
import { nextBudget } from './personal-budget.mjs';
import { projectData, personalData } from './expense-analytics.mjs';
import {
  assertCents,
  remainingFor,
  remainingBetween,
  originalShares,
  effectiveRefunds,
  splitShares,
  validateDate,
  consumptionShares,
  previewFxPosting,
} from './ledger-core.mjs';
import { refundData } from './expense-refunds.mjs';
import { grossExpenseAmount, requiresFxConfirmation } from './fx-posting.mjs';
import { normalizeFx } from './exchange-rate.mjs';
import {
  validateExpenseExtras,
  validateShareUnits,
  normalizeSchedule,
  isScheduledDate,
  occurrenceId,
} from './expense-features.mjs';
import { expenseVersion, legacyHistory, ensureHistory, appendHistory } from './expense-history.mjs';
import { randomId as newId } from './random-id.mjs';
import { normalizePayers, splitJoint } from './joint-payers.mjs';
import { prepareMemberBatch, groupData, nameKey } from './participant-groups.mjs';
import { repaymentPlan } from './settlement-plans.mjs';
import { applyPayment } from './ledger-core.mjs';
import { recordNet, reverseNet, withdrawNet } from './net-settlement-commands.mjs';
import { calendarDate, timeZone } from './ledger-time.mjs';
import { transferOwnership, leaveLedger, departedStatements } from './ledger-membership.mjs';
import {
  addComment,
  deleteComment,
  toggleReaction,
  commentRows,
  reactionRows,
} from './expense-comments.mjs';
import {
  isFamily,
  requireUnsplit,
  requireNoSplits,
  addIncome,
  removeIncome,
  setFamilyBudgets,
} from './family-ledger.mjs';

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const withId = (id, value) => ({ ...value, id });
function text(value, label, max = 120) {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > max) throw fail(`${label}不能为空，且不能超过 ${max} 个字。`);
  return result;
}
function expiryMillis(value) {
  return value?.toMillis ? value.toMillis() : new Date(value).getTime();
}
function requireUser(user) {
  if (!user?.uid || user.isAnonymous) throw fail('请先使用真实账号登录，再进行此操作。');
  return user;
}
function readable(ledger, user) {
  if (!ledger || !ledger.memberUids.includes(user.uid))
    throw fail('你还不是该账本成员。认领申请须由管理员批准。', 403);
}
function requireActive(ledger) {
  if (ledger.status === 'archived') throw fail('账本已归档，请由管理员恢复后再修改。');
}
function writable(ledger, user) {
  readable(ledger, user);
  requireActive(ledger);
}
function owner(ledger, user) {
  writable(ledger, user);
  if (ledger.ownerUid !== user.uid) throw fail('只有账本管理员可以进行此操作。', 403);
}
function receiver(ledger, expense, payer, user) {
  writable(ledger, user);
  if (ledger.ownerUid !== user.uid && payer?.uid !== user.uid)
    throw fail('只有收款人或账本管理员可以确认或撤销记录。', 403);
  if (expense.status !== 'active') throw fail('这笔费用已撤销。');
}
function expenseData(
  payload,
  members,
  uid,
  createdAt,
  { previous, ledgerCurrency, itemBasis = previous } = {},
) {
  const amountCents = assertCents(payload.amountCents);
  const fx = normalizeFx(
    payload.fx === undefined ? previous?.fx : payload.fx,
    ledgerCurrency,
    payload.date,
    amountCents,
  );
  if (
    previous &&
    (Boolean(fx) !== Boolean(previous.fx) ||
      (fx &&
        (payload.date !== previous.date ||
          Object.keys(fx).some((key) => fx[key] !== previous.fx[key]))))
  ) {
    throw fail('已入账的原币金额、汇率和消费日期不能修改。');
  }
  const payerMemberId = payload.payerMemberId;
  const shares = { ...payload.shares };
  if (!Object.hasOwn(members, payerMemberId)) throw fail('请选择账本中的付款人。');
  const entries = Object.entries(shares);
  if (entries.length > 50) throw fail('每笔费用最多选择 50 位分摊成员；账本成员数量不受此限制。');
  if (!entries.length || entries.some(([id]) => !Object.hasOwn(members, id)))
    throw fail('请选择账本中的参与成员。');
  for (const id of new Set([payerMemberId, ...entries.map(([id]) => id)]))
    if (
      members[id].status === 'inactive' &&
      !(previous && (previous.payerMemberId === id || Object.hasOwn(previous.shares, id)))
    )
      throw fail('这位成员已停用，请调整参与人或先恢复成员。');
  const total = entries.reduce((sum, [, cents]) => sum + BigInt(assertCents(cents, true)), 0n);
  if (total > BigInt(amountCents)) throw fail('分摊金额不能超过总额。');
  return {
    title: text(payload.title, '费用名称'),
    date: validateDate(payload.date),
    amountCents,
    payerMemberId,
    shares,
    ...(fx ? { fx } : {}),
    repaid: Object.fromEntries(entries.map(([id]) => [id, 0])),
    status: 'active',
    createdByUid: uid,
    createdAt,
    lastPaymentId: null,
    reversedAt: null,
    ...validateExpenseExtras({ ...payload, amountCents, shares }, itemBasis),
    sourceTemplateId: payload.sourceTemplateId || null,
    sourceDate: payload.sourceDate || null,
  };
}

function templateAccess(ledger, template, user) {
  writable(ledger, user);
  if (!template || (ledger.ownerUid !== user.uid && template.createdByUid !== user.uid))
    throw fail('只有模板创建者或账本管理员可以管理此模板。', 403);
}
function templateData(payload, members, user, timestamp, previous) {
  const schedule = normalizeSchedule(payload);
  const shares = consumptionShares(payload);
  const expense = expenseData(
    { ...payload, shares, date: today(), receipts: [], sourceTemplateId: null, sourceDate: null },
    members,
    user.uid,
    timestamp,
    { itemBasis: previous },
  );
  return {
    title: expense.title,
    amountCents: expense.amountCents,
    payerMemberId: expense.payerMemberId,
    shares: expense.shares,
    category: expense.category,
    note: expense.note,
    items: expense.items,
    ...(expense.itemRounding ? { itemRounding: expense.itemRounding } : {}),
    ...(expense.shareUnits ? { shareUnits: expense.shareUnits } : {}),
    ...(expense.adjustments ? { adjustments: expense.adjustments } : {}),
    ...schedule,
    status: previous?.status || 'active',
    createdByUid: previous?.createdByUid || user.uid,
    createdAt: previous?.createdAt || timestamp,
    updatedAt: timestamp,
  };
}
function requireOccurrence(ledger, template, date, user, record) {
  templateAccess(ledger, template, user);
  validateDate(date);
  if (
    template.status !== 'active' ||
    date > calendarDate(ledger.timeZone) ||
    !isScheduledDate(template, date)
  )
    throw fail('这期账单尚未到期或已暂停。');
  if (
    record &&
    (record.payerMemberId !== template.payerMemberId ||
      Object.keys(record.shares).some((id) => !Object.hasOwn(template.shares, id)))
  )
    throw fail('周期账单的垫付人与参与成员应与模板一致。');
}
function occurrenceData(templateId, date, status, expenseId, user, createdAt) {
  return { templateId, date, status, expenseId, createdByUid: user.uid, createdAt };
}
function requireSource(payload) {
  if (Boolean(payload.sourceTemplateId) !== Boolean(payload.sourceDate))
    throw fail('周期账单来源不完整。');
  if (payload.sourceTemplateId) occurrenceId(payload.sourceTemplateId, payload.sourceDate);
}

function paymentData(expenseId, expense, payload, uid, createdAt) {
  const amountCents = assertCents(payload.amountCents);
  const fromMemberId = payload.fromMemberId;
  const toMemberId = payload.toMemberId || expense.payerMemberId;
  if (amountCents > remainingBetween(expense, fromMemberId, toMemberId))
    throw fail('确认金额不能超过这位成员尚未偿还的金额。');
  return {
    expenseId,
    fromMemberId,
    toMemberId,
    amountCents,
    date: validateDate(payload.date || today()),
    note: String(payload.note || '')
      .trim()
      .slice(0, 300),
    type: 'payment',
    reversesId: null,
    reversedBy: null,
    createdByUid: uid,
    createdAt,
  };
}
function requireInvite(invite) {
  if (!invite || invite.status !== 'open' || expiryMillis(invite.expiresAt) <= Date.now())
    throw fail('邀请已失效、过期或被认领。');
}
function requireJoinableLedger(ledger) {
  if (ledger.status === 'archived')
    throw fail('账本已归档，管理员恢复后才能加入。', 400, 'invite_archived');
}
function inviterName(state, invite) {
  const members = Object.values(state.members[invite.ledgerId] || {});
  return members.find((member) => member.uid === invite.ownerUid)?.name || '';
}
function readableInvite(invite, user) {
  if (invite?.status === 'accepted') {
    if (invite.acceptedUid !== user.uid && invite.ownerUid !== user.uid)
      throw fail('这份邀请已由其他账号认领。', 403);
    return;
  }
  requireInvite(invite);
}
function approval(ledger, member, invite, claim, claimantUid, user) {
  owner(ledger, user);
  requireInvite(invite);
  if (!claim || claim.uid !== claimantUid || claim.status !== 'pending')
    throw fail('找不到待审核的认领申请。');
  if (!member || member.uid !== null || ledger.memberUids.includes(claimantUid))
    throw fail('成员已绑定账号，或申请人已经加入账本。');
}

export {
  text,
  expenseData,
  templateData,
  requireOccurrence,
  occurrenceData,
  requireSource,
  paymentData,
  requireInvite,
  readableInvite,
  approval,
  readable,
  owner,
  receiver,
  templateAccess,
  newId,
  withId,
  requireUser,
};

export function createStateStore({ read, mutate, user }) {
  const store = {};
  const me = () => requireUser(user);
  const rows = (table) => Object.entries(table || {}).map(([id, data]) => withId(id, data));
  Object.assign(store, {
    async personalConsumption() {
      const snapshots = await Promise.all(
        (await store.listLedgers()).map((l) => store.loadLedger(l.id)),
      );
      return {
        ...personalData(snapshots, me().uid),
        budgets: Object.values(read().personalBudgets?.[me().uid] || {}),
      };
    },
    async savePersonalBudget(payload) {
      return mutate((state, user) => {
        const map = ((state.personalBudgets ||= {})[user.uid] ||= {}),
          key = payload.month + ':' + payload.currency,
          next = nextBudget(map[key], payload);
        map[key] = next;
        return next;
      });
    },
    async setAnalyticsInclusion(id, included) {
      return mutate((state, user) => {
        const ledger = state.ledgers[id];
        readable(ledger, user);
        if (typeof included !== 'boolean') throw fail('统计范围无效。');
        (ledger.analyticsInclusions ||= {})[user.uid] = included;
      });
    },
    async updateProject(id, payload) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        owner(ledger, user);
        if (payload.expectedVersion !== (ledger.projectVersion || 1))
          throw fail('账本设置已更新，请重新打开后修改。', 409);
        const next = projectData(payload),
          title = text(payload.title, '账本名称');
        if (
          next.projectType !== 'family' &&
          isFamily(ledger) &&
          Object.keys(state.incomes?.[id] || {}).length
        )
          throw fail('账本还有收入记录，不能更改家庭账本类型。');
        if (next.projectType === 'family' && !isFamily(ledger)) requireNoSplits(state, id);
        Object.assign(ledger, next, { title, projectVersion: (ledger.projectVersion || 1) + 1 });
      });
    },
    async listLedgers() {
      const uid = me().uid;
      return rows(read().ledgers).filter((ledger) => ledger.memberUids.includes(uid));
    },
    async departedStatements() {
      const state = read();
      return Object.keys(state.departures || {}).flatMap((id) =>
        departedStatements(state, id, me().uid),
      );
    },
    async transferOwnership(id, memberId) {
      return mutate((state, user) => {
        owner(state.ledgers[id], user);
        transferOwnership(state, id, user, memberId);
      });
    },
    async leaveLedger(id, reviewedTemplates) {
      return mutate((state, user, at) => {
        readable(state.ledgers[id], user);
        return leaveLedger(state, id, user, at, reviewedTemplates);
      });
    },
    async loadLedger(id) {
      const state = read(),
        ledger = state.ledgers[id],
        user = me();
      readable(ledger, user);
      const invites =
        ledger.ownerUid === user.uid
          ? rows(state.invites).filter((invite) => invite.ledgerId === id)
          : [];
      return {
        ledger: withId(id, ledger),
        members: rows(state.members[id]),
        expenses: rows(state.expenses[id]).map((expense) => ({
          ...expense,
          version: expense.version || 1,
          history:
            expense.history ||
            legacyHistory(expense.id, expense, state.payments[id], state.members[id]),
        })),
        payments: rows(state.payments[id]),
        participantGroups: rows(state.participantGroups?.[id]),
        templates: rows(state.templates[id]),
        occurrences: rows(state.occurrences[id]),
        comments: commentRows(state, id),
        incomes: rows(state.incomes?.[id]).sort((a, b) => b.date.localeCompare(a.date)),
        reactions: reactionRows(state, id),
        invites,
        claims: invites.flatMap((invite) =>
          rows(state.claims[invite.id]).map((claim) => ({ ...claim, inviteToken: invite.id })),
        ),
      };
    },
    async createLedger(payload) {
      return mutate((state, user, createdAt) => {
        const id = newId(),
          currency = text(payload.currency || 'CNY', '币种', 3).toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) throw fail('币种应为三位代码，例如 CNY。');
        state.ledgers[id] = {
          ownerUid: user.uid,
          memberUids: [user.uid],
          title: text(payload.title, '账本名称'),
          ...projectData(payload),
          projectVersion: 1,
          currency,
          timeZone: timeZone(payload.timeZone),
          createdAt,
          lastApprovedInviteId: null,
        };
        state.members[id] = {
          owner: {
            name: text(payload.ownerName || user.displayName || '我', '成员名字'),
            uid: user.uid,
            createdAt,
            claimInviteId: null,
          },
        };
        state.expenses[id] = {};
        state.payments[id] = {};
        return id;
      });
    },
    async setLedgerStatus(id, status) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        readable(ledger, user);
        if (ledger.ownerUid !== user.uid) throw fail('只有账本管理员可以进行此操作。', 403);
        if (!['active', 'archived'].includes(status)) throw fail('账本状态无效。');
        if ((ledger.status || 'active') === status) return;
        ledger.status = status;
        ledger.archivedAt = status === 'archived' ? at : null;
        (ledger.statusHistory ||= []).push({
          status,
          at,
          actorUid: user.uid,
          actorName:
            Object.values(state.members[id]).find((m) => m.uid === user.uid)?.name ||
            user.displayName,
        });
      });
    },
    async addMember(id, name) {
      return mutate((state, user, createdAt) => {
        writable(state.ledgers[id], user);
        const memberId = newId();
        state.members[id][memberId] = {
          name: text(name, '成员名字', 40),
          uid: null,
          createdAt,
          createdByUid: user.uid,
          claimInviteId: null,
        };
        return memberId;
      });
    },
    async addMembers(id, entries) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        const prepared = prepareMemberBatch(entries, state.members[id]);
        return prepared.map((row) => {
          const memberId = row.memberId || newId();
          if (!row.memberId)
            state.members[id][memberId] = {
              name: row.name,
              uid: null,
              createdAt: at,
              createdByUid: user.uid,
              claimInviteId: null,
            };
          return withId(memberId, state.members[id][memberId]);
        });
      });
    },
    async saveParticipantGroup(id, payload, groupId) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const groups = state.participantGroups?.[id] || {},
          prior = groupId && Object.hasOwn(groups, groupId) ? groups[groupId] : null;
        if (groupId) {
          if (!prior) throw fail('这个组合已删除，请核对后继续。', 409);
          if (ledger.ownerUid !== user.uid && prior.createdByUid !== user.uid)
            throw fail('只有组合创建者或账本管理员可以修改组合。', 403);
          if (payload.expectedVersion !== prior.version)
            throw fail('组合已更新，请重新打开后修改。', 409);
        }
        const next = groupData(payload, state.members[id], prior);
        if (
          Object.entries(groups).some(
            ([key, g]) => key !== groupId && nameKey(g.name) === nameKey(next.name),
          )
        )
          throw fail('已有同名组合，请换一个名称。');
        const key = groupId || newId();
        state.participantGroups ||= {};
        state.participantGroups[id] ||= {};
        state.participantGroups[id][key] = {
          ...next,
          createdByUid: prior?.createdByUid || user.uid,
          createdAt: prior?.createdAt || at,
          updatedAt: at,
          version: (prior?.version || 0) + 1,
        };
        return withId(key, state.participantGroups[id][key]);
      });
    },
    async deleteParticipantGroup(id, groupId, expectedVersion) {
      return mutate((state, user) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const groups = state.participantGroups?.[id] || {},
          prior = Object.hasOwn(groups, groupId) ? groups[groupId] : null;
        if (!prior) throw fail('这个组合已删除，请核对后继续。', 409);
        if (ledger.ownerUid !== user.uid && prior.createdByUid !== user.uid)
          throw fail('只有组合创建者或账本管理员可以修改组合。', 403);
        if (expectedVersion !== prior.version) throw fail('组合已更新，请重新打开后修改。', 409);
        delete state.participantGroups[id][groupId];
      });
    },
    async setLedgerTimeZone(id, zone) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        owner(ledger, user);
        const next = timeZone(zone);
        if ((ledger.timeZone || 'Asia/Shanghai') === next) return;
        (ledger.timeZoneHistory ||= []).push({
          before: ledger.timeZone || 'Asia/Shanghai',
          after: next,
          at,
          actorUid: user.uid,
        });
        ledger.timeZone = next;
      });
    },
    async setMemberStatus(id, memberId, status) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        owner(ledger, user);
        const member = state.members[id]?.[memberId];
        if (member?.departedAt) throw fail('这位成员已退出账本。');
        if (!member || member.uid === ledger.ownerUid || !['active', 'inactive'].includes(status))
          throw fail('不能停用账本管理员，或成员状态无效。');
        if ((member.status || 'active') === status) return;
        if (
          status === 'inactive' &&
          Object.values(state.templates[id] || {}).some(
            (t) =>
              t.status === 'active' &&
              (t.payerMemberId === memberId || Object.hasOwn(t.shares, memberId)),
          )
        )
          throw fail('请先暂停或修改包含这位成员的模板。');
        member.status = status;
        (member.statusHistory ||= []).push({ status, at, actorUid: user.uid });
        if (status === 'inactive')
          for (const invite of Object.values(state.invites))
            if (invite.ledgerId === id && invite.memberId === memberId && invite.status === 'open')
              invite.status = 'revoked';
      });
    },
    async renameMember(id, memberId, name, expectedName) {
      return mutate((state, user, at) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const member = state.members[id]?.[memberId];
        if (member?.departedAt) throw fail('这位成员已退出账本。');
        if (
          !member ||
          member.uid ||
          (ledger.ownerUid !== user.uid && member.createdByUid !== user.uid)
        )
          throw fail('只有账本管理员或添加人可以修改临时成员。', 403);
        if (member.name !== expectedName) throw fail('成员名字已更新，请重新打开后修改。');
        const next = text(name, '成员名字', 40);
        if (next === member.name) return;
        for (const expenseId of Object.keys(state.expenses[id] || {}))
          ensureHistory(state, id, expenseId);
        (member.nameHistory ||= []).push({
          before: member.name,
          after: next,
          at,
          actorUid: user.uid,
        });
        member.name = next;
        for (const invite of Object.values(state.invites))
          if (invite.ledgerId === id && invite.memberId === memberId) invite.memberName = next;
      });
    },
    async removeMember(id, memberId) {
      return mutate((state, user) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const member = state.members[id]?.[memberId];
        if (member?.departedAt) throw fail('这位成员已退出账本。');
        if (
          !member ||
          member.uid ||
          (ledger.ownerUid !== user.uid && member.createdByUid !== user.uid)
        )
          throw fail('只有账本管理员或添加人可以修改临时成员。', 403);
        // Include reversed expenses, historical versions and templates: references must remain valid.
        const uses = (expense) =>
          expense.payerMemberId === memberId ||
          Object.hasOwn(expense.shares || {}, memberId) ||
          expense.items?.some((row) => row.memberIds.includes(memberId));
        const used =
          Object.values(state.incomes?.[id] || {}).some((income) => income.memberId === memberId) ||
          Object.values(state.expenses[id] || {}).some(
            (e) =>
              uses(e) ||
              e.history?.some((event) =>
                [event.before, event.after].some((version) => version && uses(version)),
              ),
          ) ||
          Object.values(state.templates[id] || {}).some(uses) ||
          Object.values(state.payments[id] || {}).some(
            (p) => p.fromMemberId === memberId || p.toMemberId === memberId,
          ) ||
          Object.values(state.invites).some(
            (invite) => invite.ledgerId === id && invite.memberId === memberId,
          );
        if (used) throw fail('这位成员已有账目、模板或邀请，不能移除。');
        for (const group of Object.values(state.participantGroups?.[id] || {})) {
          if (group.memberIds.includes(memberId)) {
            group.memberIds = group.memberIds.filter((key) => key !== memberId);
            group.version++;
          }
        }
        delete state.members[id][memberId];
      });
    },
    async addExpense(id, payload) {
      return mutate((state, user, createdAt) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const data = expenseData(payload, state.members[id], user.uid, createdAt, {
          ledgerCurrency: ledger.currency,
        });
        if (ledger.ownerUid !== user.uid && state.members[id][data.payerMemberId].uid !== user.uid)
          throw fail('只能记录由自己垫付的费用。', 403);
        requireUnsplit(ledger, data);
        requireSource(payload);
        const expenseId = newId();
        if (data.sourceTemplateId) {
          requireOccurrence(
            ledger,
            state.templates[id]?.[data.sourceTemplateId],
            data.sourceDate,
            user,
            data,
          );
          const key = occurrenceId(data.sourceTemplateId, data.sourceDate);
          state.occurrences[id] ||= {};
          if (state.occurrences[id][key]) throw fail('这期账单已经处理，请刷新账本。');
          state.occurrences[id][key] = occurrenceData(
            data.sourceTemplateId,
            data.sourceDate,
            'posted',
            expenseId,
            user,
            createdAt,
          );
        }
        data.receipts = data.receipts.map((file) => ({ ...file, id: newId() }));
        data.version = 1;
        state.expenses[id][expenseId] = data;
        ensureHistory(state, id, expenseId);
        return expenseId;
      });
    },
    // One bill paid by several members, saved as linked per-payer parts.
    async addJointExpense(id, payload) {
      return mutate((state, user, createdAt) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        const members = state.members[id];
        const amountCents = assertCents(payload?.amountCents);
        if (isFamily(ledger)) throw fail('家庭账本的支出不分摊，只记录付款人。');
        const payers = normalizePayers(payload.payers, amountCents, members);
        if (payload.fx || payload.items?.length || payload.sourceTemplateId)
          throw fail('共同付款暂不支持外币、消费条目或周期账单。');
        const shares = { ...payload.shares };
        const allocated = Object.values(shares).reduce(
          (sum, cents) => sum + assertCents(cents, true),
          0,
        );
        if (allocated !== amountCents) throw fail('共同付款需要把总额全部分给参与成员。');
        if (
          ledger.ownerUid !== user.uid &&
          !payers.some(([memberId]) => members[memberId].uid === user.uid)
        )
          throw fail('只能记录自己参与付款的费用。', 403);
        validateShareUnits({ ...payload, shares });
        const jointId = newId(),
          parts = splitJoint(payers, shares);
        state.expenses[id] ||= {};
        parts.forEach((part, index) => {
          const data = expenseData(
            {
              ...payload,
              shareUnits: undefined,
              amountCents: part.amountCents,
              payerMemberId: part.payerMemberId,
              shares: part.shares,
              receipts: index === 0 ? payload.receipts : [],
            },
            members,
            user.uid,
            createdAt,
            { ledgerCurrency: ledger.currency },
          );
          data.receipts = data.receipts.map((file) => ({ ...file, id: newId() }));
          data.version = 1;
          data.joint = {
            id: jointId,
            index,
            count: parts.length,
            totalCents: amountCents,
            payers: Object.fromEntries(payers),
          };
          const expenseId = newId();
          state.expenses[id][expenseId] = data;
          ensureHistory(state, id, expenseId);
        });
        return jointId;
      });
    },
    async reverseJointExpense(id, jointId) {
      return mutate((state, user, timestamp) => {
        const parts = Object.entries(state.expenses[id] || {}).filter(
          ([, e]) => e.joint?.id === jointId && e.status === 'active',
        );
        if (!parts.length) throw fail('费用不存在。');
        const ledger = state.ledgers[id];
        writable(ledger, user);
        if (
          ledger.ownerUid !== user.uid &&
          !parts.some(([, e]) => state.members[id][e.payerMemberId]?.uid === user.uid)
        )
          throw fail('只有账本管理员或付款人可以撤销这笔共同付款。', 403);
        for (const [, expense] of parts) {
          if (Object.values(expense.repaid).some((value) => value !== 0))
            throw fail('请先撤销关联的还款确认，再撤销费用。');
          if (
            effectiveRefunds(expense).length ||
            Object.values(expense.returned || {}).some(Boolean)
          )
            throw fail('请先撤销关联的退款和返还记录，再撤销费用。');
        }
        for (const [expenseId, expense] of parts) {
          ensureHistory(state, id, expenseId);
          expense.status = 'reversed';
          expense.reversedAt = timestamp;
          appendHistory(state, id, expenseId, user, timestamp, { type: 'reversed' });
        }
        return parts.length;
      });
    },
    async updateExpense(id, expenseId, payload) {
      return mutate((state, user, timestamp) => {
        const previous = state.expenses[id]?.[expenseId];
        if (!previous) throw fail('费用不存在。');
        if (previous.joint) throw fail('共同付款的账单不能单独更正，请整笔撤销后重新记录。');
        receiver(state.ledgers[id], previous, state.members[id][previous.payerMemberId], user);
        if (!Number.isSafeInteger(payload.expectedVersion) || payload.expectedVersion < 1)
          throw fail('请重新打开账单后再更正。');
        if (payload.expectedVersion !== (previous.version || 1))
          throw fail('账单已被其他成员更新。请保留输入，关闭后重新打开账单核对。', 409);
        const reason = text(payload.changeReason, '更正说明', 300),
          files = payload.receipts ?? [];
        if (!Array.isArray(files) || files.length > 3) throw fail('每笔账单最多添加 3 份收据。');
        const retained = new Set();
        const receipts = files.map((file) => {
          if (file?.id) {
            const versions = [
              previous,
              ...(previous.history || []).flatMap((event) =>
                [event.before, event.after].filter(Boolean),
              ),
            ];
            const old = versions
              .flatMap((version) => version.receipts || [])
              .find((row) => row.id === file.id);
            if (!old || retained.has(file.id)) throw fail('收据不属于这笔账单或已重复选择。');
            retained.add(file.id);
            return structuredClone(old);
          }
          return { ...validateExpenseExtras({ receipts: [file] }).receipts[0], id: newId() };
        });
        const next = expenseData(
          {
            ...payload,
            receipts: [],
            sourceTemplateId: previous.sourceTemplateId,
            sourceDate: previous.sourceDate,
          },
          state.members[id],
          previous.createdByUid,
          previous.createdAt,
          { previous, ledgerCurrency: state.ledgers[id].currency },
        );
        if (
          state.ledgers[id].ownerUid !== user.uid &&
          state.members[id][next.payerMemberId].uid !== user.uid
        )
          throw fail('只能记录由自己垫付的费用。', 403);
        requireUnsplit(state.ledgers[id], next);
        next.receipts = receipts;
        if (previous.refunds?.some((r) => next.date > r.date))
          throw fail('消费日期不能晚于已记录的退款日期。');
        // JSONB can reorder object keys. Only the field values and array
        // order carry financial meaning, including the tie order for cents.
        const financial = (record) =>
          JSON.stringify([
            record.amountCents,
            record.payerMemberId,
            Object.entries(originalShares(record)).sort(([a], [b]) => a.localeCompare(b)),
            (record.shareUnits || []).map(({ memberId, units }) => [memberId, units]),
            (record.adjustments || []).map(({ kind, mode, amountCents }) => [
              kind,
              mode,
              amountCents,
            ]),
            (record.items || []).map(({ title, amountCents, memberIds }) => [
              title,
              amountCents,
              memberIds,
            ]),
          ]);
        const financialChanged = financial(next) !== financial(previous);
        if (financialChanged && previous.fxPosting)
          throw fail('已有实际扣款记录，不能更改原始分摊。');
        if (financialChanged && Object.values(previous.repaid).some((value) => value !== 0))
          throw fail('已有收款记录。请先撤销相关收款，再更改金额、垫付人或分摊。');
        if (
          financialChanged &&
          (previous.refunds?.length || Object.values(previous.returned || {}).some(Boolean))
        )
          throw fail('已有退款记录，不能更改原金额、垫付人或分摊。');
        if (!financialChanged) next.shares = structuredClone(previous.shares);
        next.repaid = Object.fromEntries(
          Object.keys(next.shares).map((key) => [key, previous.repaid[key] || 0]),
        );
        if (previous.refunds) next.refunds = structuredClone(previous.refunds);
        if (previous.fxPosting) next.fxPosting = structuredClone(previous.fxPosting);
        if (previous.returned) next.returned = structuredClone(previous.returned);
        const before = expenseVersion(previous),
          after = expenseVersion(next);
        if (JSON.stringify(before) === JSON.stringify(after)) throw fail('没有需要保存的更改。');
        ensureHistory(state, id, expenseId);
        delete previous.shareUnits;
        delete previous.itemRounding;
        delete previous.adjustments;
        Object.assign(previous, next, {
          lastPaymentId: previous.lastPaymentId,
          updatedAt: timestamp,
        });
        appendHistory(state, id, expenseId, user, timestamp, {
          type: 'updated',
          reason,
          before,
          after,
        });
        return expenseId;
      });
    },
    async saveTemplate(id, payload, templateId) {
      return mutate((state, user, timestamp) => {
        const ledger = state.ledgers[id];
        writable(ledger, user);
        state.templates[id] ||= {};
        const previous = templateId ? state.templates[id][templateId] : null;
        if (templateId) templateAccess(ledger, previous, user);
        const record = templateData(payload, state.members[id], user, timestamp, previous);
        if (
          ledger.ownerUid !== user.uid &&
          state.members[id][record.payerMemberId].uid !== user.uid
        )
          throw fail('只能记录由自己垫付的费用。', 403);
        requireUnsplit(ledger, record);
        const key = templateId || newId();
        state.templates[id][key] = record;
        return key;
      });
    },
    async setTemplateStatus(id, templateId, status) {
      return mutate((state, user, timestamp) => {
        const template = state.templates[id]?.[templateId];
        templateAccess(state.ledgers[id], template, user);
        if (!['active', 'paused', 'archived'].includes(status)) throw fail('模板状态无效。');
        if (
          status === 'active' &&
          [template.payerMemberId, ...Object.keys(template.shares)].some(
            (key) => state.members[id][key]?.status === 'inactive',
          )
        )
          throw fail('这位成员已停用，请调整参与人或先恢复成员。');
        template.status = status;
        template.updatedAt = timestamp;
      });
    },
    async skipOccurrence(id, templateId, date) {
      return mutate((state, user, timestamp) => {
        requireOccurrence(state.ledgers[id], state.templates[id]?.[templateId], date, user);
        state.occurrences[id] ||= {};
        const key = occurrenceId(templateId, date);
        if (state.occurrences[id][key]) throw fail('这期账单已经处理，请刷新账本。');
        state.occurrences[id][key] = occurrenceData(
          templateId,
          date,
          'skipped',
          null,
          user,
          timestamp,
        );
        return key;
      });
    },
    async postFxCharge(id, payload) {
      return mutate((state, user, at) => {
        const e = state.expenses[id]?.[payload.expenseId];
        if (!e) throw fail('费用不存在。');
        receiver(state.ledgers[id], e, state.members[id][e.payerMemberId], user);
        if (payload.expectedVersion !== (e.version || 1))
          throw fail('账单已更新，请重新打开核对实际扣款。', 409);
        const reason = text(payload.reason, '调整说明', 300);
        const previousCents = grossExpenseAmount(e),
          { fxPosting } = previewFxPosting(e, payload.amountCents);
        if (
          requiresFxConfirmation(e.amountCents, fxPosting.amountCents) &&
          payload.confirmedAmountCents !== fxPosting.amountCents
        )
          throw fail('请按银行账单核对并确认本次实际扣款金额。');
        ensureHistory(state, id, payload.expenseId);
        e.fxPosting = fxPosting;
        appendHistory(state, id, payload.expenseId, user, at, {
          type: 'fx-posted',
          previousCents,
          postedCents: fxPosting.amountCents,
          reason,
        });
        return payload.expenseId;
      });
    },
    async recordRefund(id, payload) {
      return mutate((state, user, at) => {
        const e = state.expenses[id]?.[payload.expenseId];
        if (!e) throw fail('费用不存在。');
        receiver(state.ledgers[id], e, state.members[id][e.payerMemberId], user);
        if (payload.expectedVersion !== (e.version || 1))
          throw fail('账单已更新，请重新核对退款。', 409);
        const refund = {
          ...refundData(e, payload),
          id: newId(),
          createdByUid: user.uid,
          createdAt: at,
        };
        ensureHistory(state, id, payload.expenseId);
        (e.refunds ||= []).push(refund);
        appendHistory(state, id, payload.expenseId, user, at, {
          type: 'refund',
          refundId: refund.id,
          amountCents: refund.amountCents,
          toMemberId: refund.toMemberId,
          benefits: refund.benefits,
          date: refund.date,
          note: refund.note,
        });
        return refund.id;
      });
    },
    async reverseRefund(id, expenseId, payload) {
      return mutate((state, user, at) => {
        const e = state.expenses[id]?.[expenseId];
        if (!e) throw fail('费用不存在。');
        receiver(state.ledgers[id], e, state.members[id][e.payerMemberId], user);
        if (payload.expectedVersion !== (e.version || 1))
          throw fail('账单已更新，请重新核对退款。', 409);
        const r = e.refunds?.find((r) => r.id === payload.refundId && r.status === 'active');
        if (!r) throw fail('退款记录已撤销或不存在。');
        const reason = text(payload.reason, '撤销原因', 300);
        r.status = 'reversed';
        r.reversedAt = at;
        r.reversedByUid = user.uid;
        r.reverseReason = reason;
        appendHistory(state, id, expenseId, user, at, {
          type: 'refund-reversed',
          refundId: r.id,
          amountCents: r.amountCents,
          toMemberId: r.toMemberId,
          benefits: r.benefits,
          reason,
        });
      });
    },
    async addIncome(id, payload) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        return addIncome(state, id, user, at, payload);
      });
    },
    async removeIncome(id, incomeId) {
      return mutate((state, user) => {
        writable(state.ledgers[id], user);
        return removeIncome(state, id, user, incomeId);
      });
    },
    async setFamilyBudgets(id, budgets) {
      return mutate((state, user) => {
        writable(state.ledgers[id], user);
        return setFamilyBudgets(state, id, budgets);
      });
    },
    async addComment(id, expenseId, text) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        return addComment(state, id, user, at, expenseId, text);
      });
    },
    async deleteComment(id, commentId) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        return deleteComment(state, id, user, at, commentId);
      });
    },
    async toggleReaction(id, expenseId, emoji) {
      return mutate((state, user) => {
        writable(state.ledgers[id], user);
        return toggleReaction(state, id, user, expenseId, emoji);
      });
    },
    async recordNetSettlement(id, plan) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        return recordNet(state, id, user, at, plan);
      });
    },
    async reverseNetSettlement(id, payload) {
      return mutate((state, user, at) => {
        writable(state.ledgers[id], user);
        return reverseNet(state, id, user, at, payload);
      });
    },
    async withdrawNetSettlement(id, payload) {
      return mutate((state, user) => {
        writable(state.ledgers[id], user);
        return withdrawNet(state, id, user, payload);
      });
    },
    async recordPaymentBatch(id, payload) {
      return mutate((state, user, createdAt) => {
        writable(state.ledgers[id], user);
        const expenses = rows(state.expenses[id]);
        if (
          Array.isArray(payload.allocations) &&
          payload.allocations.some((row) => {
            const expense = expenses.find((e) => e.id === row?.expenseId);
            return (
              !expense ||
              expense.status !== 'active' ||
              (expense.version || 1) !== row.expectedVersion ||
              remainingBetween(expense, payload.fromMemberId, payload.toMemberId) !==
                row.expectedRemaining
            );
          })
        )
          throw fail('待结金额已变化，请重新核对分配后确认。', 409);
        const plan = repaymentPlan(expenses, payload);
        if (
          !Array.isArray(payload.allocations) ||
          plan.length !== payload.allocations.length ||
          plan.some((row, i) =>
            Object.keys(row).some((key) => row[key] !== payload.allocations[i]?.[key]),
          )
        )
          throw fail('待结金额已变化，请重新核对分配后确认。', 409);
        const prepared = plan.map((row) => {
          const expense = state.expenses[id][row.expenseId];
          receiver(state.ledgers[id], expense, state.members[id][payload.toMemberId], user);
          return {
            row,
            expense,
            data: paymentData(
              row.expenseId,
              expense,
              { ...payload, amountCents: row.amountCents },
              user.uid,
              createdAt,
            ),
          };
        });
        const batchId = newId();
        for (const { row, expense, data } of prepared) {
          const paymentId = newId();
          ensureHistory(state, id, row.expenseId);
          applyPayment(expense, data);
          expense.lastPaymentId = paymentId;
          state.payments[id][paymentId] = { ...data, batchId };
          appendHistory(state, id, row.expenseId, user, createdAt, {
            type: 'payment',
            paymentId,
            batchId,
            amountCents: data.amountCents,
            fromMemberId: data.fromMemberId,
            toMemberId: data.toMemberId,
            note: data.note,
          });
        }
        return batchId;
      });
    },
    async reversePaymentBatch(id, batchId) {
      return mutate((state, user, createdAt) => {
        const payments = Object.entries(state.payments[id] || {}).filter(
          ([, p]) => p.batchId === batchId,
        );
        if (payments.some(([, p]) => p.netSettlement)) throw fail('请整笔撤销双向净额结算。');
        if (!payments.length || payments.some(([, p]) => p.type !== 'payment' || p.reversedBy))
          throw fail('这条还款记录不可再次撤销。');
        for (const [, p] of payments) {
          const e = state.expenses[id][p.expenseId];
          receiver(state.ledgers[id], e, state.members[id][p.toMemberId], user);
        }
        const reversalBatchId = newId();
        for (const [paymentId, p] of payments) {
          const e = state.expenses[id][p.expenseId],
            reversalId = newId();
          ensureHistory(state, id, p.expenseId);
          state.payments[id][reversalId] = {
            ...p,
            batchId: reversalBatchId,
            reversesBatchId: batchId,
            type: 'reversal',
            reversesId: paymentId,
            reversedBy: null,
            date: calendarDate(state.ledgers[id].timeZone),
            note: '撤销还款确认',
            createdByUid: user.uid,
            createdAt,
          };
          p.reversedBy = reversalId;
          applyPayment(e, p, -1);
          e.lastPaymentId = reversalId;
          appendHistory(state, id, p.expenseId, user, createdAt, {
            type: 'payment-reversed',
            paymentId: reversalId,
            batchId: reversalBatchId,
            amountCents: p.amountCents,
            fromMemberId: p.fromMemberId,
            toMemberId: p.toMemberId,
          });
        }
        return reversalBatchId;
      });
    },
    async recordPayment(id, payload) {
      return mutate((state, user, createdAt) => {
        const expense = state.expenses[id]?.[payload.expenseId];
        if (!expense) throw fail('费用不存在。');
        receiver(state.ledgers[id], expense, state.members[id][payload.toMemberId], user);
        if (
          payload.expectedVersion !== (expense.version || 1) ||
          payload.expectedRemaining !==
            remainingBetween(expense, payload.fromMemberId, payload.toMemberId)
        )
          throw fail('收款信息已改变，请核对收款人和待收金额后重新确认。', 409);
        const data = paymentData(payload.expenseId, expense, payload, user.uid, createdAt),
          paymentId = newId();
        ensureHistory(state, id, payload.expenseId);
        applyPayment(expense, data);
        expense.lastPaymentId = paymentId;
        state.payments[id][paymentId] = data;
        appendHistory(state, id, payload.expenseId, user, createdAt, {
          type: 'payment',
          paymentId,
          amountCents: data.amountCents,
          fromMemberId: data.fromMemberId,
          toMemberId: data.toMemberId,
          note: data.note,
        });
        return paymentId;
      });
    },
    async reversePayment(id, paymentId) {
      return mutate((state, user, createdAt) => {
        const payment = state.payments[id]?.[paymentId];
        if (!payment || payment.type !== 'payment' || payment.reversedBy)
          throw fail('这条还款记录不可再次撤销。');
        if (payment.batchId) throw fail('请从还款流水撤销整笔汇总还款。');
        const expense = state.expenses[id][payment.expenseId];
        receiver(state.ledgers[id], expense, state.members[id][payment.toMemberId], user);
        const reversalId = newId();
        ensureHistory(state, id, payment.expenseId);
        state.payments[id][reversalId] = {
          ...payment,
          type: 'reversal',
          reversesId: paymentId,
          reversedBy: null,
          date: calendarDate(state.ledgers[id].timeZone),
          note: '撤销还款确认',
          createdByUid: user.uid,
          createdAt,
        };
        payment.reversedBy = reversalId;
        applyPayment(expense, payment, -1);
        expense.lastPaymentId = reversalId;
        appendHistory(state, id, payment.expenseId, user, createdAt, {
          type: 'payment-reversed',
          paymentId: reversalId,
          amountCents: payment.amountCents,
          fromMemberId: payment.fromMemberId,
          toMemberId: payment.toMemberId,
        });
        return reversalId;
      });
    },
    async reverseExpense(id, expenseId) {
      return mutate((state, user, timestamp) => {
        const expense = state.expenses[id]?.[expenseId];
        if (!expense) throw fail('费用不存在。');
        if (expense.joint) throw fail('这是共同付款的一部分，请整笔撤销。');
        receiver(state.ledgers[id], expense, state.members[id][expense.payerMemberId], user);
        if (Object.values(expense.repaid).some((value) => value !== 0))
          throw fail('请先撤销关联的还款确认，再撤销费用。');
        if (effectiveRefunds(expense).length || Object.values(expense.returned || {}).some(Boolean))
          throw fail('请先撤销关联的退款和返还记录，再撤销费用。');
        ensureHistory(state, id, expenseId);
        expense.status = 'reversed';
        expense.reversedAt = timestamp;
        appendHistory(state, id, expenseId, user, timestamp, { type: 'reversed' });
      });
    },
    async createInvite(id, memberId) {
      return mutate((state, user, createdAt) => {
        const ledger = state.ledgers[id];
        owner(ledger, user);
        const member = state.members[id]?.[memberId];
        if (!member || member.uid !== null || member.status === 'inactive')
          throw fail('只能邀请尚未绑定账号的临时成员。', 403);
        for (const previous of Object.values(state.invites))
          if (
            previous.ledgerId === id &&
            previous.memberId === memberId &&
            previous.status === 'open'
          )
            previous.status = 'revoked';
        const token = newId();
        state.invites[token] = {
          ledgerId: id,
          ownerUid: user.uid,
          memberId,
          memberName: member.name,
          ledgerTitle: ledger.title,
          status: 'open',
          acceptedUid: null,
          createdAt,
          expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        };
        state.claims[token] = {};
        return token;
      });
    },
    async revokeInvite(id, token) {
      return mutate((state, user) => {
        owner(state.ledgers[id], user);
        const invite = state.invites[token];
        if (!invite || invite.ledgerId !== id || invite.status !== 'open')
          throw fail('邀请已失效、过期或被认领。');
        invite.status = 'revoked';
      });
    },
    async rejectClaim(id, token, uid) {
      return mutate((state, user) => {
        owner(state.ledgers[id], user);
        const invite = state.invites[token],
          claim = state.claims[token]?.[uid];
        if (invite?.ledgerId !== id || claim?.status !== 'pending')
          throw fail('找不到待审核的认领申请。');
        claim.status = 'rejected';
      });
    },
    // The little a person may see before signing in; the token itself is the secret.
    async previewInvite(token) {
      const state = read(),
        invite = state.invites[token];
      requireInvite(invite);
      const ledger = state.ledgers[invite.ledgerId];
      requireJoinableLedger(ledger);
      return {
        ledgerTitle: ledger.title,
        memberName: invite.memberName,
        inviterName: inviterName(state, invite),
      };
    },
    async getInvite(token) {
      const user = me(),
        state = read(),
        invite = state.invites[token];
      readableInvite(invite, user);
      const ledger = state.ledgers[invite.ledgerId],
        alreadyMember = ledger.memberUids.includes(user.uid);
      if (!alreadyMember) requireJoinableLedger(ledger);
      return {
        ...withId(token, invite),
        inviterName: inviterName(state, invite),
        claimStatus: state.claims[token]?.[user.uid]?.status || null,
        alreadyMember,
      };
    },
    async claimInvite(token, { displayName } = {}) {
      return mutate((state, user, createdAt) => {
        const invite = state.invites[token];
        requireInvite(invite);
        requireJoinableLedger(state.ledgers[invite.ledgerId]);
        if (state.ledgers[invite.ledgerId].memberUids.includes(user.uid))
          throw fail('你已经是该账本成员。');
        if (!state.claims[token][user.uid])
          state.claims[token][user.uid] = {
            uid: user.uid,
            displayName: text(displayName || user.displayName || '申请人', '名字'),
            status: 'pending',
            createdAt,
          };
        return withId(user.uid, state.claims[token][user.uid]);
      });
    },
    async approveClaim(token, claimantUid) {
      return mutate((state, user) => {
        const invite = state.invites[token];
        requireInvite(invite);
        requireActive(state.ledgers[invite.ledgerId]);
        const ledger = state.ledgers[invite.ledgerId],
          member = state.members[invite.ledgerId][invite.memberId],
          claim = state.claims[token]?.[claimantUid];
        approval(ledger, member, invite, claim, claimantUid, user);
        ledger.memberUids.push(claimantUid);
        ledger.lastApprovedInviteId = token;
        member.uid = claimantUid;
        member.claimInviteId = token;
        invite.status = 'accepted';
        invite.acceptedUid = claimantUid;
        claim.status = 'approved';
      });
    },
  });
  return store;
}
