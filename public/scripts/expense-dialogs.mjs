// Expense dialogs: the entry editor, draft conflicts, expense details,
// refunds and change history.
import { openRefundEditor } from './refund-entry.mjs';
import { grossExpenseAmount } from './fx-posting.mjs';
import { categories } from './expense-analytics.mjs';
import { paymentSubmission } from './payment-submission.mjs';
import { t } from './i18n.mjs';
import {
  consumptionShares,
  expenseDebts,
  refundedTotal,
  netExpenseAmount,
} from './ledger-core.mjs';
import { openExpenseEditor } from './expense-entry.mjs';
import { receiptMarkup } from './receipt-viewer.mjs';
import { historyMarkup } from './expense-history-view.mjs';
import { fxDetailsMarkup } from './expense-fx.mjs';
import { splitTermsMarkup } from './adjustment-entry.mjs';
import { discussionMarkup, mountDiscussion } from './expense-discussion.mjs';
import { draftScope, draftKey, tabExpenseAttempt } from './expense-drafts.mjs';
import { randomId } from './random-id.mjs';
import { reconcileExpenseDraft, resolveExpenseDraft } from './expense-recovery.mjs';
import {
  $,
  escape,
  state,
  draftStore,
  money,
  memberName,
  mine,
  owner,
  archived,
  canReceive,
  receiptAction,
  usesSettlements,
  localDate,
  ledgerDate,
  avatar,
  dateText,
  toast,
  errorMessage,
} from './app-state.mjs';
import {
  autoSync,
  dialogRefresh,
  setActiveEditor,
  setDialogRefresh,
  dialogs,
  loadData,
  openDialog,
  formError,
  errorSlot,
  finishSave,
  submitForm,
} from './app-shell.mjs';
import { statusFor } from './expenses-page.mjs';
import { newLedger } from './ledger-settings.mjs';

export async function newExpense(options = {}, resumeRecord = null, { files = [] } = {}) {
  if (!state.snapshot) return newLedger();
  const operation = dialogs.begin(),
    store = state.store,
    id = state.snapshot.ledger.id;
  let snapshot = state.snapshot;
  const returnPosition = window.scrollY;
  const scope = draftScope(store.mode, store.currentUser.uid, id),
    key = resumeRecord?.key || draftKey(scope, options);
  let record,
    storageError = false;
  try {
    record = resumeRecord || (await draftStore.get(key));
  } catch {
    storageError = true;
  }
  if (!operation.isCurrent() || state.store !== store || state.snapshot?.ledger.id !== id) return;
  if (record?.scope !== scope) record = null;
  const tabAttempt = store.mode === 'api' ? tabExpenseAttempt(scope, key) : null;
  const pending = tabAttempt?.get();
  const fallbackDraft =
    tabAttempt && (storageError || pending) ? { store: tabAttempt, record: pending } : null;
  if (pending) record = pending;
  if (record) options = record.options;
  const verifying = store.mode === 'api' && Boolean(record?.attempt?.key);
  if (archived() && !verifying) {
    toast(t('账本已归档，请由管理员恢复后再修改。'));
    return;
  }
  if (options.expenseId && !verifying) {
    try {
      snapshot = await store.loadLedger(id);
    } catch (error) {
      toast(errorMessage(error));
      return;
    }
    if (!operation.isCurrent() || state.store !== store || state.snapshot?.ledger.id !== id) return;
    const latest = snapshot.expenses.find((row) => row.id === options.expenseId);
    if (!latest || latest.status !== 'active') {
      toast(t('这笔费用已撤销。'));
      return;
    }
    if (record && (record.options.initial.version || 1) !== (latest.version || 1)) {
      showDraftConflict(record, latest, snapshot);
      return;
    }
    if (!record) options = { ...options, initial: latest };
  }
  setActiveEditor(
    openExpenseEditor(
      {
        snapshot,
        user: store.currentUser,
        isOwner: owner(),
        api: store.mode === 'api',
        fallbackDraft,
        initialFiles: resumeRecord ? [] : files,
        draft: storageError || fallbackDraft ? null : { store: draftStore, key, scope, record },
        openDialog,
        submitForm,
        errorSlot,
        formError,
        today: options.templateMode ? ledgerDate() : localDate(),
        onConflict: async () => {
          await newExpense(options);
        },
        onAddMember: async (name) => {
          const memberId = await store.addMember(id, name);
          autoSync?.wake();
          return {
            id: memberId,
            name: name.trim(),
            uid: null,
            createdByUid: store.currentUser.uid,
          };
        },
        onLoadDirectory: () => store.loadLedger(id),
        onAddMembers: store.addMembers
          ? async (entries) => {
              const result = await store.addMembers(id, entries);
              autoSync?.wake();
              return result;
            }
          : null,
        onSaveGroup: async (payload, groupId) => {
          const result = await store.saveParticipantGroup(id, payload, groupId);
          autoSync?.wake();
          return result;
        },
        onDeleteGroup: async (groupId, version) => {
          await store.deleteParticipantGroup(id, groupId, version);
          autoSync?.wake();
        },
        onSave: async (payload, settings) => {
          if (store.mode === 'api' && settings.draftRequestKey) {
            const type = settings.templateMode
              ? 'saveTemplate'
              : settings.expenseId
                ? 'updateExpense'
                : payload.payers
                  ? 'addJointExpense'
                  : 'addExpense';
            const args = settings.templateMode
              ? [payload, settings.templateId || null]
              : settings.expenseId
                ? [settings.expenseId, payload]
                : [payload];
            await store.saveDraftCommand(id, type, args, settings.draftRequestKey);
          } else if (settings.templateMode)
            await store.saveTemplate(id, payload, settings.templateId);
          else if (settings.expenseId) await store.updateExpense(id, settings.expenseId, payload);
          else if (payload.payers) {
            if (!store.addJointExpense) throw new Error('当前账本不支持多人一起付款。');
            await store.addJointExpense(id, payload);
          } else await store.addExpense(id, payload);
          try {
            await settings.draftCommitted?.();
          } catch {
            /* Keep a newer draft from another tab. The bill itself is already saved. */
          }
          await finishSave(
            settings.expenseId
              ? t('更正已保存。')
              : settings.templateMode
                ? t('模板已保存。')
                : t('账单已保存。'),
          );
          window.scrollTo({ top: returnPosition, behavior: 'instant' });
          if (settings.continueEntry)
            await newExpense({ ...settings.nextEntry, entryId: randomId() });
        },
      },
      options,
    ),
  );
  if (storageError) formError(t('无法保存草稿，请先不要关闭页面。'));
}

function showDraftConflict(record, latest, snapshot) {
  const groups = reconcileExpenseDraft(record, latest);
  const labels = {
    title: t('用途'),
    date: t('日期'),
    category: t('分类'),
    financial: t('金额与分摊'),
    note: t('备注'),
    receipts: t('收据'),
  };
  const name = (id) => snapshot.members.find((m) => m.id === id)?.name || t('成员');
  const describe = (form, key) => {
    if (key === 'receipts') return form.receipts.map((row) => row.name).join('、') || t('无');
    if (key === 'category') return t(categories[form.fields.category || 'uncategorized']);
    if (key !== 'financial') return form.fields[key] || t('无');
    const shares =
      form.splitType === 'items'
        ? form.items
            .map(
              (row) =>
                `${row.title} · ${t(categories[row.category || form.fields.category || 'uncategorized'])} ${row.amount} (${row.memberIds.map(name).join('、')})`,
            )
            .join('\n')
        : form.participants
            .map(
              (id) =>
                `${name(id)}: ${form.splitType === 'percent' ? (form['data-percent'][id] || '0') + '%' : form.splitType === 'equal' ? t('均分') : form['data-share-amount'][id] || '—'}`,
            )
            .join('\n');
    return `${form.fields.amount} ${snapshot.ledger.currency} · ${t('{name}垫付', { name: name(form.fields.payer) })}
${shares}`;
  };
  openDialog(
    t('核对账单更新'),
    `<p>${t('其他成员更新了这笔账单。核对差异后继续，你的草稿仍然保留。')}</p><form id="draft-conflict-form">${groups
      .filter((row) => row.changed || row.remoteChanged)
      .map(
        (row) =>
          `<fieldset class="draft-difference"><legend>${labels[row.key]}</legend><div class="draft-comparison">${['mine', 'current'].map((choice) => `<label><strong>${choice === 'mine' ? t('我的草稿') : t('最新账单')}</strong><span>${escape(describe(row[choice], row.key))}</span>${row.conflict ? `<span><input type="radio" name="${row.key}" value="${choice}" ${row.restricted && choice === 'mine' ? 'disabled' : ''} ${choice === row.choice ? 'checked' : ''}> ${t('保留这一份')}</span>` : choice === row.choice ? `<small>${t('将保留')}</small>` : ''}</label>`).join('')}</div>${row.restricted ? `<p class="form-hint">${t('已发生收款，金额与分摊保留最新账单。')}</p>` : ''}</fieldset>`,
      )
      .join(
        '',
      )}${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('稍后处理')}</button><button type="submit" class="button primary">${t('继续编辑')}</button></div></form>`,
    '',
    true,
  );
  $('#draft-conflict-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      const next = resolveExpenseDraft(record, latest, groups, Object.fromEntries(data));
      const saved = await draftStore.put(next, record.revision);
      await newExpense(saved.options, saved);
    }),
  );
}

function expenseExtras(expense) {
  const items = expense.items || [],
    attachments = receiptMarkup(expense.receipts);
  return (
    (expense.fx ? fxDetailsMarkup(expense, state.snapshot.ledger.currency) : '') +
    splitTermsMarkup(expense, { money, memberName, escape }) +
    `<p class="form-hint">${t('分类')} · ${t(categories[expense.category || 'uncategorized'])}</p>${expense.sourceDate ? `<p class="form-hint">${t('周期账单 · {date}', { date: escape(expense.sourceDate) })}</p>` : ''}${items.length ? `<section class="detail-items"><h3>${t(expense.fxPosting || expense.refunds?.length ? '原消费明细' : '消费明细')}</h3>${items.map((item) => `<div class="detail-item"><strong>${escape(item.title)}</strong><strong>${money(item.amountCents)}</strong><small>${t(categories[item.category ?? expense.category ?? 'uncategorized'])} · ${item.memberIds.map((id) => escape(memberName(id))).join('、')}</small></div>`).join('')}</section>` : ''}${expense.note ? `<section class="detail-note"><h3>${t('备注')}</h3><p>${escape(expense.note)}</p></section>` : ''}${attachments ? `<section class="receipt-gallery"><h3>${t('收据')}</h3>${attachments}</section>` : ''}`
  );
}
export function showExpense(id) {
  const e = state.snapshot.expenses.find((e) => e.id === id);
  if (!e) return;
  const ledgerId = state.snapshot.ledger.id;
  const pending = [
    ...state.snapshot.members.map(
      (m) => paymentSubmission(state.store, ledgerId, e.id, m.id).pending,
    ),
    ...state.snapshot.members
      .filter((m) => m.id !== e.payerMemberId)
      .map(
        (m) =>
          paymentSubmission(state.store, ledgerId, e.id, e.payerMemberId, 'recordPayment', m.id)
            .pending,
      ),
  ].filter(Boolean);
  const pendingMarkup = pending
    .map(
      ({ payload: p }) =>
        `<div class="payment-record"><p>${t('上次收款结果待核实')} · ${escape(memberName(p.fromMemberId))} → ${escape(memberName(p.toMemberId))} · ${money(p.amountCents)}</p><button class="button secondary" data-payment="${escape(e.id)}" data-member="${escape(p.fromMemberId)}" ${p.fromMemberId === e.payerMemberId ? `data-to="${escape(p.toMemberId)}"` : ''}>${t('核实上次收款')}</button></div>`,
    )
    .join('');
  const shares = Object.entries(consumptionShares(e))
    .map(
      ([memberId, cents]) =>
        `<div class="member-row">${avatar(memberId)}<div class="member-info"><strong>${escape(memberName(memberId))}${memberId === e.payerMemberId ? t(' · 垫付人') : ''}</strong><small>${t('实际承担')}</small></div><strong>${money(cents)}</strong></div>`,
    )
    .join('');
  const debts = expenseDebts(e)
    .map(
      (d) =>
        `<div class="member-row"><div class="member-info"><strong>${escape(memberName(d.fromMemberId))} → ${escape(memberName(d.toMemberId))}</strong><small>${t(d.fromMemberId === e.payerMemberId ? (e.fxPosting ? '多付返还' : '退款返还') : '待付')}</small></div><strong>${money(d.amountCents)}</strong>${!pending.some((p) => p.payload.fromMemberId === d.fromMemberId && p.payload.toMemberId === d.toMemberId) && canReceive(e, d.toMemberId) ? `<button class="button secondary small-button" data-payment="${escape(e.id)}" data-member="${escape(d.fromMemberId)}" ${d.fromMemberId === e.payerMemberId ? `data-to="${escape(d.toMemberId)}"` : ''}>${receiptAction(d.toMemberId)}</button>` : ''}</div>`,
    )
    .join('');
  const refunds = (e.refunds || [])
    .map(
      (r) =>
        `<div class="payment-record"><div class="journal-row"><div><strong>${escape(r.date)} · ${t('商家退款')} ${r.status === 'reversed' ? `<span class="badge neutral">${t('已撤销')}</span>` : ''}</strong><small>${t('退款收款人')} ${escape(memberName(r.toMemberId))}${r.note ? ' · ' + escape(r.note) : ''}</small></div><strong>${money(r.amountCents)}</strong>${r.status === 'active' && canReceive(e) ? `<button class="text-link" data-reverse-refund="${escape(r.id)}" data-refund-expense="${escape(e.id)}">${t('撤销')}</button>` : ''}</div><p>${Object.entries(
          r.benefits,
        )
          .filter(([, v]) => v)
          .map(([key, v]) => `${escape(memberName(key))} −${money(v)}`)
          .join(' · ')}</p></div>`,
    )
    .join('');
  const pendingRefund = paymentSubmission(
    state.store,
    ledgerId,
    e.id,
    'refund',
    'recordRefund',
  ).pending;
  const pendingFx =
    e.fx && paymentSubmission(state.store, ledgerId, e.id, 'fx', 'postFxCharge').pending;
  const editable = e.status === 'active' && canReceive(e);
  const postingButton =
    e.fx && (pendingFx || editable)
      ? `<button class="button secondary" data-fx-posting="${escape(e.id)}">${t(pendingFx ? '核实上次操作' : '登记实际扣款')}</button>`
      : '';
  openDialog(
    escape(e.title),
    `${e.refunds?.length ? `<p class="detail-meta">${t('净消费')}</p>` : ''}<div class="detail-amount">${money(netExpenseAmount(e))}</div>${e.refunds?.length ? `<p class="detail-meta">${t(e.fxPosting ? '实际扣款总额' : '原消费')} ${money(grossExpenseAmount(e))} · ${t('累计退款')} ${money(refundedTotal(e))}</p>` : ''}<div class="detail-meta">${escape(dateText(e.date))} · ${t(usesSettlements() ? '{name}垫付' : '{name}付款', { name: escape(memberName(e.payerMemberId)) })} ${statusFor(e)}</div>${
      e.joint
        ? `<p class="detail-meta">${t(
            '共同付款，总额 {total}：{payers}。这里是 {name} 付的部分，每个人的份额按付款比例拆分。',
            {
              total: money(e.joint.totalCents),
              payers: Object.entries(e.joint.payers)
                .map(([id, cents]) => `${escape(memberName(id))} ${money(cents)}`)
                .join('、'),
              name: escape(memberName(e.payerMemberId)),
            },
          )}</p>`
        : ''
    }${usesSettlements() ? `<h3>${t('每个人的份额')}</h3>${shares}` : ''}${debts ? `<h3>${t('待结清')}</h3>${debts}` : ''}${pendingMarkup}${pendingRefund ? `<p role="status">${t('退款保存结果待核实，请核实后再记录下一笔。')}</p>` : ''}${refunds ? `<h3>${t('退款记录')}</h3>${refunds}` : ''}${expenseExtras(e)}${discussionMarkup(
      state.snapshot,
      e.id,
      {
        escape,
        memberName,
        myMemberId: mine()?.id,
        isOwner: owner(),
        canWrite: !archived() && Boolean(mine()),
      },
    )}${errorSlot()}`,
    `<div class="detail-links">${archived() ? '' : `<button class="text-link" data-template-from-expense="${escape(e.id)}">${t('存为模板')}</button>`}<button class="text-link" data-expense-history="${escape(e.id)}">${t('操作历史')}</button>${editable ? (e.joint ? `<button class="text-link danger-link" data-reverse-joint="${escape(e.joint.id)}">${t('撤销整笔共同付款')}</button>` : `<button class="text-link danger-link" data-reverse-expense="${escape(e.id)}">${t('撤销这笔账单')}</button>`) : ''}</div><div class="detail-buttons">${postingButton}${editable ? `<button class="button secondary" data-refund="${escape(e.id)}" ${!pendingRefund && netExpenseAmount(e) === 0 ? 'disabled' : ''}>${t(pendingRefund ? '核实上次退款' : '记录退款')}</button>${e.joint ? '' : `<button class="button secondary" data-edit-expense="${escape(e.id)}">${t('补充与更正')}</button>`}` : ''}<button class="button primary" data-action="close-dialog">${t('完成')}</button></div>`,
  );
  mountDiscussion($('#action-dialog'), {
    store: state.store,
    ledgerId,
    expenseId: e.id,
    reload: async () => {
      if ((await loadData(ledgerId)) && $('#action-dialog').open) dialogRefresh?.();
    },
    errorMessage,
  });
  setDialogRefresh(() => {
    const top = $('.dialog-body').scrollTop;
    showExpense(id);
    $('.dialog-body').scrollTop = top;
  });
}
export function refundDialog(expenseId) {
  const expense = state.snapshot.expenses.find((e) => e.id === expenseId);
  if (!expense || !canReceive(expense) || expense.status !== 'active') return;
  openRefundEditor({
    store: state.store,
    snapshot: state.snapshot,
    expenseId,
    openDialog,
    submitForm,
    onSaved: finishSave,
    today: localDate(),
  });
}
export function reverseRefundDialog(expenseId, refundId) {
  const e = state.snapshot.expenses.find((e) => e.id === expenseId);
  if (!e || !canReceive(e)) return;
  const ledgerId = state.snapshot.ledger.id;
  openDialog(
    t('撤销退款记录'),
    `<form id="refund-reversal-form"><p>${t('撤销后重新计算消费和待结往来，已发生的成员转账保留。')}</p><label class="form-field"><span class="field-label">${t('撤销原因')}</span><input class="form-input" name="reason" maxlength="300" required autofocus></label>${errorSlot()}<div class="form-actions"><button class="button secondary" type="button" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('确认撤销')}</button></div></form>`,
  );
  document.querySelector('#refund-reversal-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.reverseRefund(ledgerId, expenseId, {
        refundId,
        expectedVersion: e.version || 1,
        reason: data.get('reason'),
      });
      await finishSave(t('退款记录已撤销。'));
    }),
  );
}
export function showHistory(id) {
  openDialog(
    t('操作历史'),
    historyMarkup(state.snapshot, id),
    `<button class="button secondary" data-expense="${escape(id)}">${t('返回账单')}</button>`,
    true,
  );
  $('#action-dialog').classList.add('history-dialog');
  setDialogRefresh(() => {
    const top = $('.dialog-body').scrollTop;
    showHistory(id);
    $('.dialog-body').scrollTop = top;
  });
}
