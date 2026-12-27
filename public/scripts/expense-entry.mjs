import { mountAdjustments, parsedAdjustments, convertReceiptItems } from './adjustment-entry.mjs';
import { categories } from './expense-analytics.mjs';
import { t, translateError } from './i18n.mjs';
import {
  parseMoney,
  formatMoney,
  splitShares,
  consumptionShares,
  originalShares,
} from './ledger-core.mjs';
import { itemizedShares } from './expense-features.mjs';
import { readReceiptFile } from './receipt-files.mjs';
import { receiptMarkup } from './receipt-viewer.mjs';
import { draftWriter } from './expense-drafts.mjs';
import { completePercentages } from './percentage-entry.mjs';
import { randomId } from './random-id.mjs';
import { mountParticipantTools } from './participant-tools.mjs';
import { continuationOptions, memberEntryMatch, assignItemMember } from './entry-context.mjs';
import { mountExpenseFx } from './expense-fx.mjs';
import { memberTone } from './member-tone.mjs';

function recoverAttempt(attempt) {
  if (!attempt?.key) return null;
  if (attempt.payload) return attempt;
  // Older drafts stored the entire submitted command in its JSON signature.
  const payload = JSON.parse(attempt.signature)[3];
  return { key: attempt.key, payload };
}

export function openExpenseEditor(context, options = {}) {
  const { snapshot, user, isOwner, openDialog, submitForm, errorSlot, formError, onSave, today } =
    context;
  const record = context.fallbackDraft?.record || context.draft?.record;
  const prior = options.initial,
    oldDraft = record?.form;
  const s = {
    ...snapshot,
    members: snapshot.members
      .filter(
        (m) =>
          m.status !== 'inactive' ||
          (prior && (prior.payerMemberId === m.id || Object.hasOwn(prior.shares || {}, m.id))) ||
          (oldDraft &&
            (oldDraft.fields?.payer === m.id ||
              oldDraft.participants?.includes(m.id) ||
              oldDraft.items?.some((row) => row.memberIds.includes(m.id)))),
      )
      .map((m) => ({ ...m, name: m.name + (m.status === 'inactive' ? ` (${t('已停用')})` : '') })),
  };
  const $ = (selector) => document.querySelector(selector);
  const escape = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const money = (cents) => formatMoney(cents, s.ledger.currency);
  const amountText = (cents) =>
    `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
  const memberName = (id) => s.members.find((m) => m.id === id)?.name || t('成员');
  const avatar = (m) =>
    `<span class="avatar" data-tone="${memberTone(snapshot.members, m.id)}" aria-hidden="true">${escape(Array.from(m.name || '?')[0])}</span>`;
  const errorMessage = translateError;
  const localDate = () => today;
  const owner = () => isOwner;
  const state = { store: { currentUser: user } };
  const me = s.members.find((m) => m.uid === user.uid),
    initial = options.initial || {},
    templateMode = Boolean(options.templateMode),
    recurring = Boolean(options.occurrence);
  const editing = Boolean(options.expenseId),
    financialLocked =
      editing &&
      (initial.fxPosting ||
        initial.refunds?.length ||
        Object.values(initial.returned || {}).some(Boolean) ||
        Object.values(initial.repaid || {}).some((value) => value > 0));
  const availableMembers = recurring
    ? s.members.filter((m) => Object.hasOwn(initial.shares, m.id))
    : s.members;
  const recovered = record?.form,
    continuation = options.continuation;
  let sharingDetails,
    memberTools,
    fxEditor,
    saveDraft = () => Promise.resolve(),
    draftComplete = false;
  let attempt = context.api ? recoverAttempt(record?.attempt) : null;
  let splitType =
      recovered?.splitType ||
      continuation?.splitType ||
      (initial.items?.length
        ? 'items'
        : initial.shareUnits
          ? 'units'
          : initial.shares
            ? 'amount'
            : 'equal'),
    amountDraftInitialized =
      recovered?.amountDraftInitialized ??
      Boolean(initial.shares || continuation?.splitType === 'amount');
  let manualAmount =
    recovered?.manualAmount ??
    (recovered?.splitType === 'items'
      ? ''
      : (recovered?.fields?.amount ??
        (initial.amountCents ? amountText(initial.amountCents) : '')));
  let itemDrafts =
    recovered?.items ||
    (initial.items || []).map((row) => ({
      title: row.title,
      amount: amountText(row.amountCents),
      memberIds: [...row.memberIds],
      category: row.category || '',
    }));
  let receipts = recovered?.receipts || (editing ? [...(initial.receipts || [])] : []),
    readingReceipts = false,
    addingMember = false,
    assignmentMember =
      !financialLocked && !recurring && context.onAddMember
        ? recovered?.assignmentMember || null
        : null;
  const initialShares = initial.shares ? originalShares(initial) : {};
  const activeMembers = s.members.filter((m) => m.status !== 'inactive');
  const defaultIds =
    options.participantIds?.filter((id) => activeMembers.some((m) => m.id === id)) ||
    (activeMembers.length <= 8
      ? activeMembers.map((m) => m.id)
      : me && me.status !== 'inactive'
        ? [me.id]
        : []);
  const lastExpense = [...snapshot.expenses]
    .filter((e) => e.createdByUid === user.uid && e.status === 'active')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  const previousGroup = lastExpense
    ? Object.keys(consumptionShares(lastExpense)).filter((id) =>
        activeMembers.some((m) => m.id === id),
      )
    : [];
  const percentEdited = new Set(
    recovered?.percentEdited ||
      (recovered ? recovered.participants : continuation?.percentEdited || []),
  );
  const payerOptions = s.members
    .filter((m) => owner() || m.uid === state.store.currentUser.uid)
    .map(
      (m) =>
        `<option value="${escape(m.id)}" ${m.id === me?.id ? 'selected' : ''}>${escape(m.name)}${m.id === me?.id ? t('（我）') : ''}</option>`,
    )
    .join('');
  const percentRow = (m, i) =>
    `<div class="percent-field" data-percent-member="${escape(m.id)}"><div class="percent-person"><label for="percent-${i}">${escape(m.name)}</label><small id="percent-state-${i}" data-percent-state="${escape(m.id)}"></small></div><span class="split-input-unit"><input id="percent-${i}" class="form-input" type="number" min="0" max="100" step="0.01" inputmode="decimal" data-percent="${escape(m.id)}" value="0" aria-label="${t('{name}的比例', { name: escape(m.name) })}" aria-describedby="percent-state-${i} percent-result-${i}"><span>%</span></span><div class="percent-outcome"><output id="percent-result-${i}" for="new-amount percent-${i}" data-percent-result="${escape(m.id)}" class="split-converted" aria-live="off">—</output><button type="button" class="text-link" data-percent-auto="${escape(m.id)}" aria-label="${t('恢复{name}的自动比例', { name: escape(m.name) })}" hidden>${t('恢复自动')}</button></div></div>`;
  const percentRows = s.members.map(percentRow).join('');
  const amountRows = s.members
    .map(
      (m) =>
        `<label class="amount-field" data-amount-member="${escape(m.id)}"><span>${escape(m.name)}</span><span class="split-input-unit"><input class="form-input" inputmode="decimal" data-share-amount="${escape(m.id)}" placeholder="0.00" aria-label="${t('{name}承担金额', { name: escape(m.name) })}"><span>${escape(s.ledger.currency)}</span></span></label>`,
    )
    .join('');
  openDialog(
    t('记一笔共同开销'),
    `<form id="expense-form"><div class="entry-layout"><div class="entry-fields"><label class="form-field"><span class="field-label">${t('金额 ·')} ${escape(s.ledger.currency)}</span><input name="amount" id="new-amount" class="form-input amount-input" inputmode="decimal" placeholder="0.00" required autofocus></label><label class="form-field"><span class="field-label">${t('花在了哪里？')}</span><input class="form-input" name="title" maxlength="100" placeholder="${t('例如：周五一起吃火锅')}" required></label><div class="form-grid entry-basics"><label class="form-field"><span class="field-label">${t('谁先垫付')}</span><select class="form-select" name="payer">${payerOptions}</select></label><label class="form-field"><span class="field-label">${t('日期')}</span><input class="form-input" name="date" type="date" value="${localDate()}" required></label></div><fieldset class="participant-fieldset"><legend class="field-label">${t('谁参与这笔消费')}</legend><div class="participant-selection"><div class="participant-grid">${s.members.map((m, i) => `<label class="member-check"><input type="checkbox" name="participant" value="${escape(m.id)}" ${defaultIds.includes(m.id) ? 'checked' : ''}>${avatar(m)}<span>${escape(m.name)}</span></label>`).join('')}</div></div></fieldset><div class="split-choice" role="group" aria-label="${t('分摊方式')}"><button type="button" class="chip active" data-split="equal" aria-pressed="true">${t('均分')}</button><button type="button" class="chip" data-split="percent" aria-pressed="false">${t('按比例')}</button><button type="button" class="chip" data-split="amount" aria-pressed="false">${t('按金额')}</button></div><div id="percent-fields" hidden>${percentRows}</div><div id="amount-fields" hidden><p class="form-hint">${t('直接填写每个人承担的金额，合计需要与账单总额一致。')}</p>${amountRows}<p id="amount-summary" class="split-summary" role="status"></p></div></div><aside class="entry-preview"><h3>${t(editing && (initial.fxPosting || initial.refunds?.length) ? '原始分摊' : '分摊预览')}</h3><div id="split-preview"><p class="muted">${t('填写金额后，就能看到每人承担多少。')}</p></div></aside></div>${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('取消')}</button><button class="button primary" type="submit">${t('保存账单')}</button></div></form>`,
    '',
    true,
  );
  const form = $('#expense-form');
  const categoryOptions = (value = '', inherit = false) =>
    (inherit ? `<option value="">${t('沿用账单分类')}</option>` : '') +
    Object.entries(categories)
      .map(
        ([id, label]) =>
          `<option value="${id}" ${value === id ? 'selected' : ''}>${t(label)}</option>`,
      )
      .join('');
  form.elements.title
    .closest('label')
    .insertAdjacentHTML(
      'afterend',
      `<label class="form-field"><span class="field-label">${t('分类')}</span><select class="form-select" name="category">${categoryOptions(initial.category || 'uncategorized')}</select></label>`,
    );
  $('#dialog-title').textContent = editing
    ? t('补充与更正账单')
    : templateMode
      ? options.templateId
        ? t('编辑账单模板')
        : t('新建账单模板')
      : recurring
        ? t('确认本期账单')
        : t('记一笔共同开销');
  const saveButton = form.querySelector('[type="submit"]');
  const saveSummary = document.createElement('span');
  saveSummary.className = 'entry-save-summary';
  saveButton.textContent = editing
    ? t('保存更正')
    : templateMode
      ? t('保存模板')
      : recurring
        ? t('确认并记账')
        : t('保存账单');
  form.elements.title.value = initial.title || '';
  form.elements.amount.value = initial.amountCents ? amountText(initial.amountCents) : '';
  form.elements.date.value = editing
    ? initial.date
    : options.occurrence?.date || continuation?.date || options.suggestedDate || today;
  if (
    initial.payerMemberId &&
    [...form.elements.payer.options].some((o) => o.value === initial.payerMemberId)
  )
    form.elements.payer.value = initial.payerMemberId;
  if (continuation) {
    form.elements.payer.value = continuation.payerMemberId;
    form.elements.payer.required = true;
  }
  form
    .querySelectorAll('[data-percent]')
    .forEach((input) => (input.value = continuation?.percentages?.[input.dataset.percent] ?? '0'));
  if (recurring) form.elements.payer.disabled = true;
  form.querySelectorAll('[name="participant"]').forEach((input) => {
    if (initial.shares) input.checked = Object.hasOwn(initialShares, input.value);
    if (recurring) {
      input.disabled = true;
      input.closest('label').hidden = !Object.hasOwn(initial.shares, input.value);
      input.checked = Object.hasOwn(initial.shares, input.value);
    }
  });
  form.querySelectorAll('[data-share-amount]').forEach((input) => {
    if (Object.hasOwn(initialShares, input.dataset.shareAmount))
      input.value = amountText(initialShares[input.dataset.shareAmount]);
  });
  if (!recurring && !financialLocked) {
    form.querySelector('.participant-selection').insertAdjacentHTML(
      'beforebegin',
      `<div class="participant-tools">
          <span id="participant-count"></span>
          ${context.onAddMember ? `<button type="button" class="text-link" id="entry-member-toggle" aria-controls="entry-member-add" aria-expanded="false">${t('加人')}</button>` : ''}
          <div class="participant-presets">
            <button type="button" class="text-link" id="participants-clear">${t('清空选择')}</button>
            ${previousGroup.length ? `<button type="button" class="text-link" id="participants-previous">${t('上次组合')}</button>` : ''}
            ${s.members.length <= 50 ? `<button type="button" class="text-link" id="participants-all">${t('全选')}</button>` : ''}
          </div>
        </div>`,
    );
    form
      .querySelector('.participant-grid')
      .insertAdjacentHTML(
        'beforebegin',
        `<label class="member-search" ${s.members.length <= 4 ? 'hidden' : ''}><span class="sr-only">${t('搜索参与人')}</span><input type="search" class="form-input" id="participant-search" placeholder="${t('搜索参与人')}"></label>`,
      );
    $('#participants-previous')?.addEventListener('click', () => {
      form
        .querySelectorAll('[name="participant"]')
        .forEach((row) => (row.checked = previousGroup.includes(row.value)));
      preview();
      saveDraft();
    });
    $('#participant-search').addEventListener('input', (event) => {
      const query = event.target.value.trim().toLocaleLowerCase();
      form
        .querySelectorAll('.member-check')
        .forEach((row) => (row.hidden = !row.textContent.toLocaleLowerCase().includes(query)));
    });
    for (const [selector, checked] of [
      ['#participants-clear', false],
      ['#participants-all', true],
    ])
      $(selector)?.addEventListener('click', () => {
        form.querySelectorAll('[name="participant"]').forEach((row) => (row.checked = checked));
        preview();
        saveDraft();
      });
  }

  const unitsRow = (m) =>
    `<label class="amount-field" data-units-member="${escape(m.id)}"><span>${escape(m.name)}</span><input class="form-input" inputmode="numeric" data-share-units="${escape(m.id)}" value="${escape(recovered?.['data-share-units']?.[m.id] ?? initial.shareUnits?.find((row) => row.memberId === m.id)?.units ?? 1)}"></label>`;
  $('#amount-fields').insertAdjacentHTML(
    'afterend',
    `<div id="units-fields" hidden>${s.members.map(unitsRow).join('')}<p class="form-hint">${t('填写本笔各自的份数，例如 2、2、1。')}</p></div>`,
  );
  const splitChoices = form.querySelector('.split-choice');
  splitChoices.insertAdjacentHTML(
    'beforeend',
    `<button type="button" class="chip" data-split="units" aria-pressed="false">${t('按份数')}</button><button type="button" class="chip" data-split="items" aria-pressed="false">${t('逐项分摊')}</button>`,
  );
  let splitSummary;
  if (!selfOnly()) {
    const details = document.createElement('details');
    details.className = 'entry-split-method';
    details.open = splitType !== 'equal';
    splitSummary = document.createElement('summary');
    splitChoices.before(details);
    details.append(splitSummary, splitChoices);
  }
  const fields = form.querySelector('.entry-fields');
  fields.insertAdjacentHTML(
    'beforeend',
    `<div id="item-fields" hidden><p class="form-hint">${t('每项单独选择参与人，条目金额自动汇总。')}</p><div id="item-list" class="item-list"></div><button type="button" class="button secondary" id="add-item">${t('添加条目')}</button></div>
    <details class="entry-extras" ${initial.note || editing ? 'open' : ''}><summary>${templateMode ? t('备注') : t('备注与收据')}</summary><label class="form-field"><span class="field-label">${t('备注（选填）')}</span><textarea name="note" class="form-input" maxlength="1000" rows="3"></textarea></label>${templateMode ? '' : `<div class="receipt-dropzone" id="receipt-dropzone" tabindex="0" role="group" aria-label="${t('添加截图或收据')}"><label class="form-field"><span class="field-label">${t('添加截图或收据')}</span><input id="receipt-files" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple></label><p class="form-hint">${t('也可以拖入文件，或粘贴截图。')}</p><p class="form-hint">${t('最多 3 份。图片最大 10 MB，超过 2 MB 自动压缩；PDF 最大 2 MB。')}</p></div><div id="receipt-list" class="receipt-list"></div><p id="receipt-status" class="form-hint" role="status"></p>${editing ? `<p class="form-hint">${t('移除的附件仍保留在操作历史中。')}</p>` : ''}`}</details>`,
  );
  // Rarely changed fields share one collapsed section, so payer, participants and
  // split stay close to the amount. Budgets make categories central to family ledgers.
  const more = selfOnly() ? null : form.querySelector('.entry-extras');
  if (more) {
    const summary = more.querySelector('summary'),
      category = form.elements.category,
      family = s.ledger.projectType === 'family';
    if (!family) summary.after(category.closest('label'));
    const describe = () => {
      const parts = [
        family ? '' : t('分类'),
        templateMode || editing ? '' : t('外币'),
        templateMode ? t('备注') : t('备注与收据'),
      ].filter(Boolean);
      summary.textContent = `${t('更多')} · ${parts.join(t('、'))}`;
      if (!family && category.value !== 'uncategorized')
        summary.textContent += ` · ${t(categories[category.value])}`;
    };
    category.addEventListener('change', describe);
    describe();
    queueMicrotask(describe);
  }
  if (initial.receiptCurrency) {
    const review = document.createElement('section');
    review.className = 'receipt-review';
    const total = initial.receiptTotalCents ? amountText(initial.receiptTotalCents) : t('待核对');
    review.innerHTML = `<h3 tabindex="-1">${t('小票识别结果')}<strong>${escape(initial.receiptCurrency)} ${escape(total)}</strong></h3>`;
    // Keep a single list so preview, removal and draft recovery share the same attachments.
    review.append($('#receipt-list'), $('#receipt-status'));
    fields.prepend(review);
  }
  if (editing)
    fields.insertAdjacentHTML(
      'beforeend',
      `<label class="form-field change-reason"><span class="field-label">${t('更正说明')}</span><input name="changeReason" class="form-input" maxlength="300" placeholder="${t('例如：补充付款截图，或更正住宿金额')}" required></label>`,
    );
  if (financialLocked)
    fields.insertAdjacentHTML(
      'afterbegin',
      `<p class="form-hint">${t(initial.fxPosting ? '已有实际扣款记录，不能更改原始分摊。' : initial.refunds?.length ? '已有退款记录，可更正名称、日期、分类、备注和附件；原金额和分摊保持不变。' : '已有收款，可补充备注和附件；更改金额或分摊前，请先撤销相关收款。')}</p>`,
    );
  form.elements.note.value = initial.note || '';
  if (templateMode) {
    form.elements.date.closest('label').hidden = true;
    form.elements.date.required = false;
    fields.insertAdjacentHTML(
      'beforeend',
      `<section class="schedule-fields"><div class="form-grid"><label class="form-field"><span class="field-label">${t('重复周期')}</span><select name="frequency" class="form-select"><option value="none">${t('不重复，仅作模板')}</option><option value="weekly">${t('每周')}</option><option value="monthly">${t('每月')}</option><option value="yearly">${t('每年')}</option></select></label><label class="form-field" id="schedule-start"><span class="field-label">${t('首次日期')}</span><input type="date" name="startDate" class="form-input" value="${today}"></label></div><p class="form-hint" id="schedule-hint">${t('到期后进入待确认，确认后才计入支出。月末日期自动适应当月天数。')}</p></section>`,
    );
    form.elements.frequency.value = initial.frequency || 'none';
    form.elements.startDate.value = initial.startDate || today;
    const updateSchedule = () => {
      const repeat = form.elements.frequency.value !== 'none';
      $('#schedule-start').hidden = !repeat;
      form.elements.startDate.required = repeat;
      $('#schedule-hint').hidden = !repeat;
    };
    form.elements.frequency.addEventListener('change', updateSchedule);
    updateSchedule();
  }
  // The ordering of checkboxes can change after a backup import. Saved order
  // breaks rounding ties, so keep it for diners who are still selected.
  function inSavedOrder(ids, saved = []) {
    return [...saved.filter((id) => ids.includes(id)), ...ids.filter((id) => !saved.includes(id))];
  }
  function readItemDrafts() {
    return [...form.querySelectorAll('.item-row')].map((row, index) => ({
      title: row.querySelector('[data-item-title]').value,
      amount: row.querySelector('[data-item-amount]').value,
      category: row.querySelector('[data-item-category]').value,
      memberIds:
        s.ledger.projectType === 'family'
          ? [form.elements.payer.value]
          : inSavedOrder(
              [...row.querySelectorAll('[data-item-member]:checked')].map((input) => input.value),
              itemDrafts[index]?.memberIds,
            ),
    }));
  }
  function renderItems(refreshTools = true) {
    $('#item-list').innerHTML = itemDrafts
      .map(
        (row, i) =>
          `<fieldset class="item-row"><legend>${t('条目 {number}', { number: i + 1 })}</legend><div class="item-top"><label class="form-field"><span class="field-label">${t('条目名称')}</span><input data-item-title class="form-input" maxlength="120" value="${escape(row.title)}" aria-label="${t('条目 {number} 名称', { number: i + 1 })}"></label><label class="form-field"><span class="field-label">${t('金额')} · ${escape(initial.receiptCurrency || s.ledger.currency)}</span><input data-item-amount class="form-input" inputmode="decimal" placeholder="0.00" value="${escape(row.amount)}" aria-label="${t('条目 {number} 金额', { number: i + 1 })}"></label><button type="button" class="text-link danger-link" data-remove-item="${i}" aria-label="${t('删除条目 {number}', { number: i + 1 })}">${t('删除')}</button></div><label class="form-field"><span class="field-label">${t('分类')}</span><select class="form-select" data-item-category>${categoryOptions(row.category, true)}</select></label><div class="item-members" ${s.ledger.projectType === 'family' ? 'hidden' : ''} role="group" aria-label="${t('条目 {number} 参与人', { number: i + 1 })}">${availableMembers.map((m) => `<label><input type="checkbox" data-item-member value="${escape(m.id)}" ${row.memberIds.includes(m.id) ? 'checked' : ''}>${escape(m.name)}</label>`).join('')}</div></fieldset>`,
      )
      .join('');
    $('#add-item').disabled = itemDrafts.length >= 8;
    renderItemPicker();
    if (refreshTools) memberTools?.modeChanged();
  }
  function renderItemPicker() {
    const panel = $('#item-member-picker');
    if (!panel) return;
    panel.hidden = !assignmentMember || splitType !== 'items';
    if (panel.hidden) return;
    const rows = readItemDrafts();
    panel.innerHTML = `<fieldset><legend>${t('{name}参与哪些条目？', { name: escape(memberName(assignmentMember)) })}</legend>${rows.map((row, i) => `<label class="item-assignment-choice"><input type="checkbox" data-assign-item="${i}" ${row.memberIds.includes(assignmentMember) ? 'checked' : ''}><span>${escape(row.title) || t('条目 {number}', { number: i + 1 })}</span><span>${escape(row.amount || '0.00')} ${escape(s.ledger.currency)}</span></label>`).join('')}</fieldset><p id="item-assignment-result" class="form-hint" role="status"></p><div class="item-assignment-actions"><button type="button" class="button secondary" id="item-assignment-done">${t('完成选择')}</button><button type="button" class="text-link" id="item-assignment-skip">${t('暂不分摊')}</button></div>`;
  }
  function assignmentPending() {
    return (
      splitType === 'items' &&
      assignmentMember &&
      !readItemDrafts().some((row) => row.memberIds.includes(assignmentMember))
    );
  }
  function showAssignment(memberId) {
    if (assignmentPending() && assignmentMember !== memberId) {
      $('#entry-member-error').textContent = t('请先选择参与条目，或选择暂不分摊。');
      $('#entry-member-error').hidden = false;
      return false;
    }
    assignmentMember = memberId;
    renderItemPicker();
    $('#item-member-picker input')?.focus();
    return true;
  }
  function updateMode() {
    const itemMode = splitType === 'items';
    memberTools?.modeChanged();
    if ($('#entry-member-feedback')) $('#entry-member-feedback').hidden = true;
    renderItemPicker();
    if ($('#entry-add-member') && !addingMember)
      $('#entry-add-member').textContent = t(itemMode ? '添加参与人' : '添加并选择');
    $('#percent-fields').hidden = splitType !== 'percent';
    $('#amount-fields').hidden = splitType !== 'amount';
    $('#units-fields').hidden = splitType !== 'units';
    $('#item-fields').hidden = !itemMode;
    form.querySelector('.participant-fieldset').hidden =
      (itemMode && !$('#entry-member-toggle')) ||
      (s.ledger.projectType === 'family' && !financialLocked);
    form.querySelector('.participant-selection').hidden = itemMode;
    const presets = form.querySelector('.participant-presets');
    if (presets) presets.hidden = itemMode;
    form.elements.amount.readOnly = itemMode || financialLocked;
    splitChoices.querySelectorAll('[data-split]').forEach((button) => {
      const active = button.dataset.split === splitType;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      if (active && splitSummary)
        splitSummary.textContent = `${t('分摊方式')} · ${button.textContent}`;
    });
    if (itemMode && !itemDrafts.length) {
      itemDrafts = [
        {
          title: '',
          amount: '',
          memberIds: [...form.querySelectorAll('[name="participant"]:checked')].map(
            (input) => input.value,
          ),
        },
      ];
      renderItems();
    }
  }
  $('#add-item').addEventListener('click', () => {
    itemDrafts = readItemDrafts();
    if (itemDrafts.length >= 8) return;
    itemDrafts.push({
      title: '',
      amount: '',
      memberIds: [...form.querySelectorAll('[name="participant"]:checked')].map(
        (input) => input.value,
      ),
    });
    renderItems();
    $('#item-list').lastElementChild.querySelector('input').focus();
    preview();
    saveDraft();
  });
  $('#item-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-item]');
    if (!button) return;
    itemDrafts = readItemDrafts();
    itemDrafts.splice(Number(button.dataset.removeItem), 1);
    renderItems();
    $('#add-item').focus();
    preview();
    saveDraft();
  });
  renderItems();
  function showMemberEntry(open) {
    if (open && sharingDetails) sharingDetails.open = true;
    $('#entry-member-add').hidden = !open;
    $('#entry-member-toggle').setAttribute('aria-expanded', String(open));
  }
  if (context.onAddMember && !recurring && !financialLocked) {
    form
      .querySelector('.participant-tools')
      .insertAdjacentHTML(
        'afterend',
        `<div class="entry-member-add" id="entry-member-add" hidden><p class="form-hint">${t('新成员会同时加入账本。')}</p><div class="inline-member-fields"><label class="form-field"><span class="field-label">${t('伙伴怎么称呼？')}</span><input class="form-input" name="inlineMemberName" maxlength="40" autocomplete="off"></label><button type="button" class="button secondary" id="entry-add-member">${t('添加并选择')}</button><button type="button" class="text-link" id="entry-members-done">${t('完成添加')}</button></div><p id="entry-member-feedback" class="form-hint" role="status" hidden></p><div id="entry-member-matches" class="member-matches"></div><div id="item-member-picker" class="item-member-picker" hidden></div><p class="form-error" id="entry-member-error" role="alert" hidden></p></div>`,
      );
    const input = form.elements.inlineMemberName,
      toggle = $('#entry-member-toggle'),
      button = $('#entry-add-member'),
      error = $('#entry-member-error');
    function closeMemberEntry() {
      if (assignmentPending()) {
        error.textContent = t('请先选择参与条目，或选择暂不分摊。');
        error.hidden = false;
        $('#item-member-picker input')?.focus();
        return;
      }
      showMemberEntry(false);
      toggle.focus();
    }
    toggle.addEventListener('click', () => {
      if (!$('#entry-member-add').hidden) return closeMemberEntry();
      showMemberEntry(true);
      input.focus();
    });
    $('#entry-members-done').addEventListener('click', closeMemberEntry);
    const matches = $('#entry-member-matches');
    function showMatches() {
      const query = input.value.trim().toLocaleLowerCase(),
        candidates = s.members.filter(
          (m) => m.status !== 'inactive' && m.name.toLocaleLowerCase().includes(query),
        );
      matches.innerHTML = query
        ? candidates
            .map((m) => {
              const twins = candidates.filter(
                (other) => other.name.toLocaleLowerCase() === m.name.toLocaleLowerCase(),
              );
              return `<button type="button" class="button secondary small-button" data-existing-member="${escape(m.id)}">${t('选择已有成员：{name}', { name: escape(m.name) })}${twins.length > 1 ? ` · ${t(m.uid ? '已加入' : '临时成员')} · ${t('同名成员 {number}', { number: twins.indexOf(m) + 1 })}` : ''}</button>`;
            })
            .join('')
        : '';
      button.textContent = t(
        memberEntryMatch(s.members, input.value).action === 'create' || !query
          ? splitType === 'items'
            ? '添加参与人'
            : '添加并选择'
          : '另建同名成员',
      );
    }
    input.addEventListener('input', () => {
      error.hidden = true;
      $('#entry-member-feedback').hidden = true;
      showMatches();
    });
    function chooseExisting(id) {
      if (addingMember) return;
      error.hidden = true;
      $('#entry-member-feedback').hidden = true;
      const checkbox = [...form.querySelectorAll('[name="participant"]')].find(
        (row) => row.value === id,
      );
      if (splitType === 'items') {
        if (!showAssignment(id)) return;
      } else if (!checkbox.checked) {
        if (form.querySelectorAll('[name="participant"]:checked').length >= 50) {
          error.textContent = t('已选 50 人，请先取消一位再选择。');
          error.hidden = false;
          return;
        }
        checkbox.checked = true;
      }
      input.value = '';
      matches.innerHTML = '';
      showMatches();
      if (splitType !== 'items') input.focus();
      preview();
      saveDraft();
    }
    matches.addEventListener('click', (event) => {
      const target = event.target.closest('[data-existing-member]');
      if (target) chooseExisting(target.dataset.existingMember);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      if (addingMember) return;
      const match = memberEntryMatch(s.members, input.value);
      if (match.action === 'select') chooseExisting(match.member.id);
      else if (match.action === 'choose') {
        showMatches();
        error.textContent = t('找到多个同名成员，请选择一位。');
        error.hidden = false;
        matches.querySelector('button')?.focus();
      } else button.click();
    });
    $('#item-member-picker').addEventListener('change', (event) => {
      if (!event.target.matches('[data-assign-item]')) return;
      try {
        itemDrafts = assignItemMember(
          readItemDrafts(),
          assignmentMember,
          Number(event.target.dataset.assignItem),
          event.target.checked,
        );
        form
          .querySelectorAll('.item-row')
          .forEach((row, i) =>
            row
              .querySelectorAll('[data-item-member]')
              .forEach((box) => (box.checked = itemDrafts[i].memberIds.includes(box.value))),
          );
        error.hidden = true;
        $('#form-error').hidden = true;
        preview();
        saveDraft();
      } catch (problem) {
        event.target.checked = !event.target.checked;
        error.textContent = errorMessage(problem);
        error.hidden = false;
      }
    });
    $('#item-member-picker').addEventListener('click', (event) => {
      if (!event.target.closest('#item-assignment-done,#item-assignment-skip')) return;
      if (event.target.closest('#item-assignment-done') && assignmentPending()) {
        error.textContent = t('请先选择参与条目，或选择暂不分摊。');
        error.hidden = false;
        return;
      }
      assignmentMember = null;
      renderItemPicker();
      error.hidden = true;
      $('#form-error').hidden = true;
      input.focus();
      saveDraft();
    });
    button.addEventListener('click', async () => {
      if (addingMember) return;
      if (assignmentPending()) {
        error.textContent = t('请先选择参与条目，或选择暂不分摊。');
        error.hidden = false;
        return;
      }
      const name = input.value.trim();
      error.hidden = true;
      if (!name) {
        error.textContent = t('请填写伙伴的称呼。');
        error.hidden = false;
        input.focus();
        return;
      }
      if (selectedMembers().length >= 50) {
        error.textContent = t('已选 50 人，请先取消一位再选择。');
        error.hidden = false;
        return;
      }
      addingMember = true;
      button.disabled = true;
      input.disabled = true;
      toggle.disabled = true;
      $('#entry-members-done').disabled = true;
      saveButton.disabled = true;
      button.textContent = t('正在添加…');
      try {
        const m = await context.onAddMember(name);
        if (!form.isConnected) return;
        registerMember(m, true);
        itemDrafts = readItemDrafts();
        renderItems();
        input.value = '';
        matches.innerHTML = '';
        input.disabled = false;
        input.focus();
        updateMode();
        preview();
        const feedback = $('#entry-member-feedback');
        feedback.textContent = t(
          splitType === 'items'
            ? '已添加{name}，请在消费条目中勾选参与。'
            : splitType === 'amount'
              ? '已添加{name}，请填写承担金额。'
              : splitType === 'percent'
                ? '已添加{name}，请核对比例与承担金额。'
                : '已添加{name}，均分金额已更新。',
          { name: m.name },
        );
        feedback.hidden = splitType === 'items';
        if (splitType === 'items') {
          showAssignment(m.id);
          preview();
        }
        await saveDraft();
      } catch (problem) {
        if (form.isConnected) {
          error.textContent = errorMessage(problem);
          error.hidden = false;
        }
      } finally {
        addingMember = false;
        if (form.isConnected) {
          button.disabled = false;
          input.disabled = false;
          toggle.disabled = false;
          $('#entry-members-done').disabled = false;
          saveButton.disabled = readingReceipts;
          button.textContent = t(splitType === 'items' ? '添加参与人' : '添加并选择');
        }
      }
    });
  }
  function registerMember(m, selected = false) {
    const prior = s.members.find((row) => row.id === m.id);
    if (prior) {
      Object.assign(prior, m);
      form.querySelectorAll('[name="participant"]').forEach((box) => {
        if (box.value === m.id) box.closest('label').lastElementChild.textContent = m.name;
      });
      form.querySelectorAll('[data-percent-member]').forEach((row) => {
        if (row.dataset.percentMember === m.id) row.querySelector('label').textContent = m.name;
      });
      form.querySelectorAll('[data-amount-member]').forEach((row) => {
        if (row.dataset.amountMember === m.id) row.firstElementChild.textContent = m.name;
      });
      [...form.elements.payer.options].forEach((option) => {
        if (option.value === m.id)
          option.textContent = m.name + (m.id === me?.id ? t('（我）') : '');
      });
      return;
    }
    s.members.push(m);
    if ($('#participants-all')) $('#participants-all').hidden = s.members.length > 50;
    if (s.members.length > 4 && form.querySelector('.member-search'))
      form.querySelector('.member-search').hidden = false;
    const i = s.members.length - 1,
      id = escape(m.id),
      label = escape(m.name);
    form
      .querySelector('.participant-grid')
      .insertAdjacentHTML(
        'beforeend',
        `<label class="member-check"><input type="checkbox" name="participant" value="${id}" ${selected ? 'checked' : ''}>${avatar(m)}<span>${label}</span></label>`,
      );
    $('#units-fields').insertAdjacentHTML('beforeend', unitsRow(m));
    $('#percent-fields').insertAdjacentHTML('beforeend', percentRow(m, i));
    $('#amount-fields').insertAdjacentHTML(
      'beforeend',
      `<label class="amount-field" data-amount-member="${id}"><span>${label}</span><span class="split-input-unit"><input class="form-input" inputmode="decimal" data-share-amount="${id}" placeholder="0.00" aria-label="${t('{name}承担金额', { name: label })}"><span>${escape(s.ledger.currency)}</span></span></label>`,
    );
    const jointToggle = form.querySelector('[data-joint-toggle]');
    if (jointToggle && m.status !== 'inactive') {
      $('#joint-summary').insertAdjacentHTML('beforebegin', jointPayerRow(m));
      jointToggle.hidden = form.querySelectorAll('[data-joint-amount]').length < 2;
    }
    if (owner())
      form.elements.payer.insertAdjacentHTML(
        'beforeend',
        `<option value="${id}">${label}</option>`,
      );
  }
  function renderReceipts() {
    $('#receipt-list').innerHTML = receipts
      .map(
        (receipt, i) =>
          `<div class="receipt-edit-row">${receiptMarkup([receipt])}<button type="button" class="text-link danger-link" data-remove-receipt="${i}" aria-label="${t('移除收据 {name}', { name: escape(receipt.name) })}">${t('移除')}</button></div>`,
      )
      .join('');
  }
  async function addReceipts(files) {
    const input = $('#receipt-files');
    if (!files.length || readingReceipts) return;
    if (receipts.length + files.length > 3) {
      formError(t('最多添加 3 份收据。'));
      input.value = '';
      return;
    }
    readingReceipts = true;
    saveButton.disabled = true;
    input.disabled = true;
    $('#receipt-status').textContent = t('正在处理收据…');
    try {
      const added = [];
      for (const file of files) added.push(await readReceiptFile(file));
      if (!form.isConnected) return;
      receipts.push(...added);
      renderReceipts();
      saveDraft();
      $('#form-error').hidden = true;
    } catch (error) {
      if (form.isConnected) formError(errorMessage(error));
    } finally {
      readingReceipts = false;
      if (form.isConnected) {
        saveButton.disabled = addingMember;
        input.disabled = false;
        input.value = '';
        $('#receipt-status').textContent = '';
      }
    }
  }
  $('#receipt-files')?.addEventListener('change', (event) => addReceipts([...event.target.files]));
  // Joint payers: several members paid parts of this bill (new bills only).
  let jointMode = false;
  function jointPayerRow(m) {
    return `<label class="amount-field"><span>${escape(m.name)}</span><span class="split-input-unit"><input class="form-input" inputmode="decimal" placeholder="0.00" data-joint-amount="${escape(m.id)}" aria-label="${escape(t('{name}付了多少', { name: m.name }))}"><span>${escape(s.ledger.currency)}</span></span></label>`;
  }
  if (!editing && !templateMode && !recurring && s.ledger.projectType !== 'family') {
    form.elements.payer
      .closest('.form-grid')
      .insertAdjacentHTML(
        'afterend',
        `<button type="button" class="text-link joint-toggle" data-joint-toggle aria-expanded="false">${t('多人一起付款')}</button><div class="joint-payers" id="joint-payers" hidden><p class="form-hint">${t('填写每个人实际付了多少，合计等于总额。每个人的份额会按付款比例拆到各付款人名下。')}</p>${activeMembers.map(jointPayerRow).join('')}<p class="split-summary" id="joint-summary" role="status"></p></div>`,
      );
    const toggle = form.querySelector('[data-joint-toggle]'),
      panel = $('#joint-payers');
    toggle.hidden = activeMembers.length < 2;
    const jointAmounts = () => {
      const result = {};
      for (const input of panel.querySelectorAll('[data-joint-amount]'))
        if (input.value.trim()) result[input.dataset.jointAmount] = parseMoney(input.value.trim());
      return result;
    };
    const summarize = () => {
      let text = '';
      try {
        const paid = Object.values(jointAmounts()).reduce((sum, cents) => sum + cents, 0);
        const total = calculate().amount;
        text = t('已填 {paid} / 总额 {total}', { paid: money(paid), total: money(total) });
      } catch {}
      $('#joint-summary').textContent = text;
    };
    toggle.addEventListener('click', () => {
      jointMode = !jointMode;
      panel.hidden = !jointMode;
      toggle.setAttribute('aria-expanded', String(jointMode));
      toggle.textContent = t(jointMode ? '改回一个人付款' : '多人一起付款');
      form.elements.payer.disabled = jointMode;
      form.elements.payer.closest('.form-field').hidden = jointMode;
      if (jointMode) {
        const payer = panel.querySelector(`[data-joint-amount="${form.elements.payer.value}"]`);
        payer?.focus();
      }
      summarize();
      preview();
    });
    panel.addEventListener('input', summarize);
    form.elements.amount.addEventListener('input', () => jointMode && summarize());
    context.jointPayers = () => (jointMode ? jointAmounts() : null);
  }
  // Smart entry passes the photographed receipt along with its recognized fields.
  if (!recovered && context.initialFiles?.length) addReceipts(context.initialFiles);
  const dropzone = $('#receipt-dropzone');
  dropzone?.addEventListener('dragover', (event) => {
    if ([...event.dataTransfer.types].includes('Files')) {
      event.preventDefault();
      dropzone.classList.add('dragging');
    }
  });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragging'));
  dropzone?.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragging');
    addReceipts([...event.dataTransfer.files]);
  });
  if (!templateMode)
    form.addEventListener('paste', (event) => {
      const files = [...(event.clipboardData?.files || [])].filter((file) =>
        file.type.startsWith('image/'),
      );
      if (files.length) {
        event.preventDefault();
        form.querySelector('.entry-extras').open = true;
        addReceipts(files);
      }
    });
  if (!templateMode) renderReceipts();
  $('#receipt-list')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-receipt]');
    if (button) {
      receipts.splice(Number(button.dataset.removeReceipt), 1);
      renderReceipts();
      saveDraft();
    }
  });
  const draftValues = (attribute) =>
    Object.fromEntries(
      [...form.querySelectorAll(`[${attribute}]`)].map((input) => [
        input.getAttribute(attribute),
        input.value,
      ]),
    );
  const receiptCurrency = initial.receiptCurrency;
  const foreignReceipt = receiptCurrency && receiptCurrency !== s.ledger.currency;
  const readAdjustments = mountAdjustments($('#item-fields'), {
    initial,
    recovered,
    currency: escape(receiptCurrency || s.ledger.currency),
    locked: Boolean(financialLocked),
  });
  if (receiptCurrency && initial.items?.length) {
    const field = document.createElement('label');
    field.className = 'form-field';
    field.innerHTML = `<span>${t('小票最终实付（含已付小费）')} · ${escape(receiptCurrency)}</span><input class="form-input" name="receiptPaid" inputmode="decimal">`;
    $('#item-fields').prepend(field);
    if (foreignReceipt)
      form.elements.receiptPaid.addEventListener('input', () => {
        if (form.elements.fxOriginal) {
          form.elements.fxOriginal.value = form.elements.receiptPaid.value;
          form.elements.fxOriginal.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
    form.elements.receiptPaid.value =
      recovered?.receiptPaid ??
      (initial.receiptTotalCents ? amountText(initial.receiptTotalCents) : '');
  }
  if (initial.tipUnconfirmed) {
    const tipHint = document.createElement('p');
    tipHint.className = 'form-hint';
    tipHint.textContent = t('小票上的小费尚未确认，请核对实际支付的总额。');
    form.elements.amount.closest('label').after(tipHint);
  }
  function selectedParticipants() {
    const ids = [...form.querySelectorAll('[name="participant"]:checked')].map(
      (input) => input.value,
    );
    if (splitType !== 'units') return ids;
    const saved =
      (recovered?.splitType === 'units'
        ? recovered.participants
        : initial.shareUnits?.map((row) => row.memberId)) || [];
    return inSavedOrder(ids, saved);
  }
  function calculate() {
    if (splitType === 'items') {
      let items = readItemDrafts().map((row) => ({
          title: row.title,
          amountCents: parseMoney(row.amount),
          memberIds: row.memberIds,
          category: row.category || undefined,
        })),
        adjustments = parsedAdjustments(readAdjustments());
      const previous = editing || options.templateId ? initial : undefined;
      let result = itemizedShares(items, adjustments, previous);
      if (
        form.elements.receiptPaid &&
        (!form.elements.receiptPaid.value ||
          result.amountCents !== parseMoney(form.elements.receiptPaid.value))
      )
        throw new Error('条目与优惠、附加费的合计须等于小票最终实付，请核对。');
      if (foreignReceipt) {
        if (!fxEditor?.active()) throw new Error('请按小票币种填写原币金额与汇率。');
        const booked = fxEditor.amount(),
          fx = fxEditor.metadata(booked);
        if (fx.originalAmountCents !== result.amountCents || fx.currency !== receiptCurrency)
          throw new Error('请按小票币种填写原币金额与汇率。');
        ({ items, adjustments } = convertReceiptItems(items, adjustments, fx, booked));
        result = itemizedShares(items, adjustments, previous);
      }
      if (fxEditor?.active() && fxEditor.amount() !== result.amountCents)
        throw new Error('条目合计必须等于换算后的记账金额。');
      return {
        amount: result.amountCents,
        shares: result.shares,
        ids: Object.keys(result.shares),
        items: result.items,
        adjustments,
      };
    }
    const amount = fxEditor?.active() ? fxEditor.amount() : parseMoney(form.elements.amount.value),
      ids = selectedParticipants();
    // Preserve a percentage bill's implicit payer remainder when only metadata changes.
    // An implicit payer remainder may sit outside the explicitly selected shares.
    if (
      editing &&
      splitType === 'amount' &&
      amount === initial.amountCents &&
      form.elements.payer.value === initial.payerMemberId
    ) {
      const values = draftValues('data-share-amount');
      if (
        ids.length === Object.keys(initialShares).length &&
        ids.every(
          (id) =>
            Object.hasOwn(initialShares, id) &&
            parseMoney(values[id], { allowZero: true }) === initialShares[id],
        )
      ) {
        return { amount, shares: { ...initial.shares }, ids: Object.keys(initial.shares) };
      }
    }
    if (ids.length > 50) throw new Error('每笔最多选择 50 位分摊成员。');
    if (splitType === 'units') {
      const units = draftValues('data-share-units');
      return {
        amount,
        ids,
        shares: splitShares(amount, ids, { type: 'units', units }),
        shareUnits: ids.map((memberId) => ({ memberId, units: Number(units[memberId]) })),
      };
    }
    return {
      amount,
      ids,
      shares: splitShares(amount, ids, {
        type: splitType,
        percentages: draftValues('data-percent'),
        amounts: draftValues('data-share-amount'),
      }),
    };
  }
  function amountSummary(chosen) {
    const summary = $('#amount-summary');
    summary.dataset.state = '';
    try {
      const total = parseMoney(form.elements.amount.value),
        values = draftValues('data-share-amount');
      let assigned = 0n,
        missing = 0;
      for (const id of chosen) {
        if (!values[id].trim()) {
          missing++;
          continue;
        }
        assigned += BigInt(parseMoney(values[id], { allowZero: true }));
      }
      if (assigned > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('分配金额合计超出支持范围。');
      const sum = Number(assigned),
        difference = total - sum;
      summary.textContent = `${t('已分配 {amount}', { amount: money(sum) })} · ${difference > 0 ? t('还差 {amount}', { amount: money(difference) }) : difference < 0 ? t('超出 {amount}', { amount: money(-difference) }) : t('与总额一致')}${missing ? ` · ${t('{count}人未填写', { count: missing })}` : ''}`;
      summary.dataset.state =
        difference < 0 ? 'error' : difference === 0 && !missing ? 'success' : '';
    } catch (error) {
      summary.textContent = form.elements.amount.value
        ? errorMessage(error)
        : t('先填写账单总额，再分配每个人的金额。');
    }
  }
  function selectedMembers() {
    return splitType === 'items'
      ? [...new Set(readItemDrafts().flatMap((row) => row.memberIds))]
      : [...form.querySelectorAll('[name="participant"]:checked')].map((input) => input.value);
  }
  function preview() {
    updateSharing();
    const chosen = [...form.querySelectorAll('[name="participant"]:checked')].map(
      (input) => input.value,
    );
    memberTools?.updateCurrent();
    if ($('#participant-count')) {
      const count = splitType === 'items' ? selectedMembers().length : chosen.length;
      $('#participant-count').textContent = t(
        s.members.length >= 50 ? '已选 {count} 人 · 最多 50 人' : '已选 {count} 人',
        { count },
      );
    }
    saveSummary.textContent = '';
    const fxActive = fxEditor?.active();
    form.elements.amount.readOnly = Boolean(fxActive || splitType === 'items' || financialLocked);
    if (fxActive || splitType === 'items') {
      try {
        form.elements.amount.value = amountText(fxActive ? fxEditor.amount() : calculate().amount);
      } catch {
        form.elements.amount.value = '';
      }
    }
    form.querySelectorAll('[data-percent-member]').forEach((e) => {
      e.hidden = !chosen.includes(e.dataset.percentMember);
      e.querySelector('input').disabled = financialLocked || e.hidden || splitType !== 'percent';
    });
    form.querySelectorAll('[data-units-member]').forEach((row) => {
      row.hidden = !chosen.includes(row.dataset.unitsMember);
      row.querySelector('input').disabled = financialLocked || row.hidden || splitType !== 'units';
    });
    form.querySelectorAll('[data-amount-member]').forEach((e) => {
      e.hidden = !chosen.includes(e.dataset.amountMember);
      e.querySelector('input').disabled = financialLocked || e.hidden || splitType !== 'amount';
    });
    form.querySelectorAll('[data-percent-result]').forEach((e) => {
      e.textContent = '—';
    });
    if (splitType === 'percent') {
      const completed = completePercentages(chosen, draftValues('data-percent'), [
        ...percentEdited,
      ]);
      if (completed)
        form.querySelectorAll('[data-percent]').forEach((input) => {
          if (chosen.includes(input.dataset.percent))
            input.value = completed[input.dataset.percent];
        });
    }
    form
      .querySelectorAll('[data-percent-state]')
      .forEach(
        (el) => (el.textContent = t(percentEdited.has(el.dataset.percentState) ? '手动' : '自动')),
      );
    form
      .querySelectorAll('[data-percent-auto]')
      .forEach((el) => (el.hidden = financialLocked || !percentEdited.has(el.dataset.percentAuto)));
    if (splitType === 'items' && assignmentMember) {
      const rows = readItemDrafts(),
        count = rows.filter((row) => row.memberIds.includes(assignmentMember)).length,
        result = $('#item-assignment-result');
      if (result) {
        result.textContent = t('已选 {count} 项', { count });
        try {
          result.textContent += ` · ${money(calculate().shares[assignmentMember] || 0)}`;
        } catch {}
      }
      $('#item-assignment-skip').hidden = count > 0;
      $('#item-member-picker')
        .querySelectorAll('[data-assign-item]')
        .forEach((box) => {
          const row = rows[Number(box.dataset.assignItem)];
          if (row) {
            box.checked = row.memberIds.includes(assignmentMember);
            box.nextElementSibling.textContent =
              row.title || t('条目 {number}', { number: Number(box.dataset.assignItem) + 1 });
            box.parentElement.lastElementChild.textContent = `${row.amount || '0.00'} ${initial.receiptCurrency || s.ledger.currency}`;
          }
        });
    }
    if (splitType === 'amount') amountSummary(chosen);
    try {
      const { amount, shares, ids } = calculate(),
        payer = form.elements.payer.value,
        total = Object.values(shares).reduce((a, b) => a + b, 0),
        self = (shares[payer] || 0) + (amount - total),
        repaid = editing
          ? Object.values(initial.repaid || {}).reduce((sum, value) => sum + value, 0)
          : 0,
        remaining = money(Math.max(0, amount - self - repaid));
      if (
        !editing &&
        !recurring &&
        !templateMode &&
        !jointMode &&
        payer &&
        s.ledger.projectType !== 'family' &&
        s.members.length > 1
      )
        saveSummary.textContent = t('{count} 人 · 垫付人待收 {amount}', {
          count: ids.length,
          amount: remaining,
        });
      if (splitType === 'percent')
        form.querySelectorAll('[data-percent-result]').forEach((e) => {
          if (Object.hasOwn(shares, e.dataset.percentResult))
            e.textContent = money(shares[e.dataset.percentResult]);
        });
      const actual = consumptionShares({ amountCents: amount, shares, payerMemberId: payer });
      $('#split-preview').innerHTML = `<div class="preview-list">${Object.keys(actual)
        .map(
          (id) =>
            `<div class="preview-row"><span>${escape(memberName(id))}${id === payer ? ` <small>${t('垫付人')}</small>` : ''}</span><strong>${money(actual[id])}</strong></div>`,
        )
        .join(
          '',
        )}</div>${amount - total ? `<p class="form-hint">${t('未分配 {amount}，由垫付人承担。', { amount: money(amount - total) })}</p>` : ''}<div class="preview-total"><span>${t('总额')}</span><strong>${money(amount)}</strong></div>${(editing && (initial.fxPosting || initial.refunds?.length)) || jointMode ? '' : `<p class="form-hint">${t('垫付人自付 {self}，待收回 {remaining}。', { self: money(self), remaining })}</p>`}`;
    } catch (error) {
      const blankItems =
        splitType === 'items' &&
        readItemDrafts().every((row) => !row.title.trim() && !row.amount.trim());
      $('#split-preview').innerHTML =
        `<p class="form-hint">${escape(blankItems ? t('填写条目和金额，选择实际参与人。') : splitType === 'items' || form.elements.amount.value ? errorMessage(error) : t('填写金额后，就能看到每人承担多少。'))}</p>`;
    }
  }
  if (!financialLocked) {
    $('#percent-fields').insertAdjacentHTML(
      'beforeend',
      `<button type="button" class="text-link" id="percent-reset">${t('重新均分比例')}</button>`,
    );
    $('#percent-reset').addEventListener('click', () => {
      percentEdited.clear();
      preview();
      saveDraft();
    });
  }
  $('#percent-fields').addEventListener('click', (event) => {
    const button = event.target.closest('[data-percent-auto]');
    if (!button || financialLocked) return;
    percentEdited.delete(button.dataset.percentAuto);
    preview();
    saveDraft();
    form.querySelectorAll('[data-percent]').forEach((input) => {
      if (input.dataset.percent === button.dataset.percentAuto) input.focus();
    });
  });
  const chosenCount = () => form.querySelectorAll('[name="participant"]:checked').length;
  form.addEventListener('input', (event) => {
    if (event.target.hasAttribute('data-assign-item')) return;
    if (event.target.hasAttribute('data-share-amount')) amountDraftInitialized = true;
    if (event.target.hasAttribute('data-percent')) {
      if (chosenCount() === 2) percentEdited.clear();
      percentEdited.add(event.target.dataset.percent);
    }
    $('#form-error').hidden = true;
    preview();
  });
  form.addEventListener('change', preview);
  form.querySelectorAll('[data-split]').forEach((button) =>
    button.addEventListener('click', () => {
      const leavingItems = splitType === 'items' && button.dataset.split !== 'items';
      let convertedItems = null;
      if (leavingItems) {
        // Restore a manual draft when one exists. Otherwise initialize from the
        // same valid item calculation, including its participants and shares.
        if (!manualAmount.trim())
          try {
            convertedItems = calculate();
            manualAmount = amountText(convertedItems.amount);
            form
              .querySelectorAll('[name="participant"]')
              .forEach((box) => (box.checked = convertedItems.ids.includes(box.value)));
          } catch {
            /* An unfinished item list cannot initialize another split method. */
          }
        form.elements.amount.value = manualAmount;
      }
      if (button.dataset.split === 'amount' && !amountDraftInitialized) {
        try {
          const data = new FormData(form),
            amount = parseMoney(data.get('amount')),
            ids = data.getAll('participant');
          let shares;
          if (leavingItems) shares = convertedItems?.shares || splitShares(amount, ids);
          else
            try {
              shares = calculate().shares;
            } catch {
              shares = splitShares(amount, ids);
            }
          const remainder = amount - Object.values(shares).reduce((sum, value) => sum + value, 0),
            payer = data.get('payer');
          if (remainder && ids.includes(payer)) shares[payer] += remainder;
          form.querySelectorAll('[data-share-amount]').forEach((input) => {
            if (Object.hasOwn(shares, input.dataset.shareAmount))
              input.value = amountText(shares[input.dataset.shareAmount]);
          });
          amountDraftInitialized = true;
        } catch {
          /* Leave fields empty until an amount and participants are available. */
        }
      }
      if (splitType !== 'items') manualAmount = form.elements.amount.value;
      splitType = button.dataset.split;
      updateMode();
      $('#form-error').hidden = true;
      preview();
      saveDraft();
    }),
  );
  // Enter submits with the first submit button in the form, so saving comes first in
  // the markup; the stylesheet shows the continue button before it.
  if (!editing && !templateMode && !recurring)
    saveButton.insertAdjacentHTML(
      'afterend',
      `<button type="submit" class="button secondary" name="continueEntry" value="yes">${t('保存并继续记')}</button>`,
    );
  saveButton.insertAdjacentHTML(
    'afterend',
    `<button type="submit" class="button primary" name="verifyExpense" formnovalidate hidden>${t('核实上次保存')}</button>`,
  );
  form
    .querySelector('.entry-layout')
    .insertAdjacentHTML('afterend', '<p data-pending-expense role="status" hidden></p>');
  function showAttempt() {
    const locked = Boolean(attempt);
    saveSummary.hidden = locked;
    const message = form.querySelector('[data-pending-expense]');
    message.hidden = !locked;
    message.textContent = locked
      ? t('待核实：{title} · {amount}。重试将核实原账单。', {
          title: attempt.payload.title,
          amount: money(attempt.payload.amountCents),
        })
      : '';
    if (locked && context.fallbackDraft)
      message.textContent += ' ' + t('若浏览器也禁用了标签页存储，请在刷新或关闭此页前完成核实。');
    form.querySelector('.entry-layout').hidden = locked;
    saveButton.hidden = locked;
    if (form.elements.continueEntry) form.elements.continueEntry.hidden = locked;
    form.elements.verifyExpense.hidden = !locked;
    if (locked) fxEditor?.pauseLookup?.();
  }
  function prepareSubmission(data, continueEntry) {
    if (addingMember) throw new Error('成员正在添加，请稍候再保存。');
    if (assignmentPending()) {
      showMemberEntry(true);
      $('#item-member-picker input')?.focus();
      throw new Error('请先选择参与条目，或选择暂不分摊。');
    }
    if (readingReceipts) throw new Error('收据正在处理，请稍候再保存。');
    if (memberTools && !memberTools.readyToSave()) return null;
    const { amount, shares, ids, items = [], adjustments, shareUnits } = calculate();
    const payload = {
      title: data.get('title').trim(),
      date: data.get('date') || today,
      amountCents: amount,
      payerMemberId: form.elements.payer.value,
      shares,
      items,
      ...(shareUnits ? { shareUnits } : {}),
      ...(adjustments?.length ? { adjustments } : {}),
      category: data.get('category'),
      note: data.get('note').trim(),
      receipts,
    };
    if (fxEditor?.active()) payload.fx = fxEditor.metadata(amount);
    const payers = context.jointPayers?.();
    if (payers) {
      if (payload.fx || items.length) throw new Error('共同付款暂不支持外币、消费条目或周期账单。');
      if (Object.keys(payers).length < 2) throw new Error('共同付款请选择 2–10 位付款人。');
      if (Object.values(payers).reduce((sum, cents) => sum + cents, 0) !== amount)
        throw new Error('各付款人的金额合计需要等于账单总额。');
      payload.payers = payers;
      payload.payerMemberId = Object.keys(payers)[0];
    }
    if (editing) {
      payload.expectedVersion = initial.version || 1;
      payload.changeReason = data.get('changeReason');
      payload.receipts = receipts.map((file) => (file.id ? { id: file.id } : file));
    }
    if (templateMode) {
      payload.frequency = data.get('frequency');
      payload.startDate = payload.frequency === 'none' ? null : data.get('startDate');
    }
    if (recurring) {
      payload.sourceTemplateId = initial.id;
      payload.sourceDate = options.occurrence.date;
    }
    return {
      payload: structuredClone(payload),
      continueEntry,
      participantIds: ids,
      nextEntry: continuationOptions(payload, {
        splitType,
        participantIds: ids,
        percentages: draftValues('data-percent'),
        percentEdited: [...percentEdited],
      }),
    };
  }
  form.addEventListener('submit', (e) =>
    submitForm(e, async (data) => {
      const replaying = Boolean(attempt);
      const submission = attempt || prepareSubmission(data, e.submitter?.name === 'continueEntry');
      if (!submission) return;
      if (context.api && !attempt) {
        attempt = submission;
        attempt.key = randomId();
        showAttempt();
        try {
          if (context.fallbackDraft)
            context.fallbackDraft.store.save({ options, attempt, form: capture() });
          else {
            await saveDraft(true);
            if (writer?.error) throw writer.error;
          }
        } catch (error) {
          attempt = null;
          showAttempt();
          throw error;
        }
      }
      const { payload, continueEntry, participantIds, nextEntry, key } = submission;
      try {
        await onSave(payload, {
          ...options,
          continueEntry,
          participantIds,
          nextEntry,
          draftRequestKey: key,
          draftCommitted: async () => {
            draftComplete = true;
            context.fallbackDraft?.store.clear(key);
            await writer?.clear();
          },
        });
      } catch (error) {
        const status = error.status ?? error.statusCode;
        if (
          context.api &&
          status >= 400 &&
          status < 500 &&
          !([408, 429].includes(status) || (replaying && [401, 403].includes(status)))
        ) {
          context.fallbackDraft?.store.clear(key);
          attempt = null;
          showAttempt();
          await saveDraft(true);
        }
        if (editing && context.draft && (error.status === 409 || error.statusCode === 409)) {
          if (!$('#review-conflict')) {
            $('#form-error').insertAdjacentHTML(
              'afterend',
              `<button type="button" class="button secondary" id="review-conflict">${t('核对最新账单')}</button>`,
            );
            $('#review-conflict').addEventListener('click', async () => {
              await saveDraft(true);
              await context.onConflict();
            });
          }
          throw new Error('账单有新修改，请先核对差异。');
        }
        throw error;
      }
    }),
  );
  if (recovered) {
    for (const [name, value] of Object.entries(recovered.fields || {}))
      if (form.elements[name] && name !== 'participant') form.elements[name].value = value;
    form
      .querySelectorAll('[name="participant"]')
      .forEach((input) => (input.checked = recovered.participants.includes(input.value)));
    for (const attribute of ['data-percent', 'data-share-amount'])
      form.querySelectorAll(`[${attribute}]`).forEach((input) => {
        input.value = recovered[attribute]?.[input.getAttribute(attribute)] ?? '';
      });
    if (templateMode) form.elements.frequency.dispatchEvent(new Event('change'));
  }
  fxEditor = mountExpenseFx({
    form,
    ledgerCurrency: s.ledger.currency,
    initial,
    editing,
    templateMode,
    recovered: recovered?.fxDraft,
    // Trip ledgers can default new bills to the destination currency.
    defaultCurrency:
      !editing && !recovered && !initial.amountCents
        ? initial.foreignCurrency || s.ledger.tripCurrency
        : null,
    changed: () => {
      preview();
      saveDraft();
    },
    lookup: context.lookupExchangeRate,
    home: more && !editing ? more.querySelector('summary') : null,
  });
  if (foreignReceipt && form.elements.fxOriginal && form.elements.receiptPaid) {
    form.elements.fxOriginal.addEventListener('input', () => {
      form.elements.receiptPaid.value = form.elements.fxOriginal.value;
    });
  }
  updateMode();
  if (assignmentMember) showMemberEntry(true);
  if (financialLocked)
    form
      .querySelectorAll(
        '[name="payer"],[name="participant"],[data-split],[data-percent],[data-share-amount],[data-item-title],[data-item-amount],[data-item-member],[data-remove-item],#add-item',
      )
      .forEach((input) => (input.disabled = true));
  preview();
  // On phones, focusing the title scrolls the scanned total out of view.
  if (receiptCurrency && !recovered) form.querySelector('.receipt-review h3').focus();
  else if (splitType === 'items' && !recovered) form.elements.title.focus();
  if (context.onAddMembers && !recurring && !financialLocked) {
    let disabledBefore = [];
    function validateSelection(ids, replace, indexes) {
      if (assignmentPending()) throw new Error('请先选择参与条目，或选择暂不分摊。');
      if (new Set(replace ? ids : [...selectedMembers(), ...ids]).size > 50)
        throw new Error('已选 50 人，请先取消一位再选择。');
      if (splitType === 'items' && (!indexes?.length || indexes.some((i) => !readItemDrafts()[i])))
        throw new Error('请至少选择一个消费条目。');
    }
    memberTools = mountParticipantTools({
      host: $('#entry-member-error'),
      reveal: () => showMemberEntry(true),
      escape,
      members: s.members,
      user,
      owner: isOwner,
      recovered: recovered?.participantTools,
      items: () => (splitType === 'items' ? readItemDrafts() : null),
      selected: selectedMembers,
      validateSelection,
      busy: () => addingMember || readingReceipts,
      setBusy(value) {
        addingMember = value;
        if (value) {
          disabledBefore = [...form.querySelectorAll('input,textarea,select,button')].map((el) => [
            el,
            el.disabled,
          ]);
          disabledBefore.forEach(([el]) => (el.disabled = true));
        } else {
          disabledBefore.forEach(([el, disabled]) => {
            if (el.isConnected) el.disabled = disabled;
          });
          preview();
        }
      },
      changed() {
        preview();
        saveDraft();
      },
      loadDirectory: context.onLoadDirectory,
      addMembers: context.onAddMembers,
      saveGroup: context.onSaveGroup,
      deleteGroup: context.onDeleteGroup,
      apply(members, replace, indexes) {
        const ids = members.map((m) => m.id);
        validateSelection(ids, replace, indexes);
        members.forEach((m) => registerMember(m));
        if (splitType === 'items') {
          itemDrafts = readItemDrafts().map((row, i) =>
            indexes.includes(i)
              ? { ...row, memberIds: [...new Set([...row.memberIds, ...ids])] }
              : row,
          );
          renderItems(false);
        } else
          form
            .querySelectorAll('[name="participant"]')
            .forEach((box) => (box.checked = ids.includes(box.value) || (!replace && box.checked)));
        $('#form-error').hidden = true;
        preview();
        saveDraft();
      },
    });
  }
  // Only a self-only personal ledger starts with the sharing controls collapsed.
  // Custom-share drafts and multi-member ledgers keep those controls visible.
  function selfOnly() {
    return (
      s.ledger.projectType === 'personal' && s.members.length === 1 && s.members[0].id === me?.id
    );
  }
  function simpleSharing() {
    const ids = [...form.querySelectorAll('[name="participant"]:checked')].map(
      (input) => input.value,
    );
    return (
      selfOnly() &&
      splitType === 'equal' &&
      form.elements.payer.value === me.id &&
      ids.length === 1 &&
      ids[0] === me.id
    );
  }
  function updateSharing() {
    if (!sharingDetails || !form.isConnected) return;
    if (!simpleSharing()) sharingDetails.open = true;
    sharingDetails.querySelector('summary').hidden = !simpleSharing();
    const compact = !sharingDetails.open;
    form.querySelector('.entry-layout').classList.toggle('personal-entry', compact);
    form.querySelector('.entry-preview').hidden = compact;
    form.closest('dialog')?.classList.toggle('personal-entry-dialog', compact);
    if (!editing && !templateMode && !recurring)
      $('#dialog-title').textContent = t(selfOnly() ? '记一笔日常开销' : '记一笔共同开销');
    form.elements.title.placeholder = t(
      selfOnly() ? '例如：早餐、地铁或日用品' : '例如：周五一起吃火锅',
    );
  }
  if (selfOnly()) {
    sharingDetails = document.createElement('details');
    sharingDetails.className = 'entry-sharing';
    sharingDetails.innerHTML = `<summary>${t('分摊设置与参与人')}</summary><div class="entry-sharing-fields"></div>`;
    fields.insertBefore(sharingDetails, fields.querySelector(':scope > .entry-extras'));
    const sharingFields = sharingDetails.querySelector('.entry-sharing-fields');
    sharingFields.append(form.elements.payer.closest('label'));
    const dateRow = form.elements.date.closest('.form-grid');
    dateRow.prepend(form.elements.category.closest('label'));
    for (const selector of [
      '.participant-fieldset',
      '.split-choice',
      '#percent-fields',
      '#amount-fields',
      '#units-fields',
      '#item-fields',
    ]) {
      const node = form.querySelector(selector);
      if (node) sharingFields.append(node);
    }
    sharingDetails.open = !simpleSharing() || Boolean($('#entry-member-add:not([hidden])'));
    sharingDetails.addEventListener('toggle', updateSharing);
    updateSharing();
  }
  // Family ledgers never split: the payer alone carries each expense.
  if (s.ledger.projectType === 'family' && !financialLocked) {
    for (const selector of [
      '.participant-fieldset',
      '.entry-split-method',
      '.split-choice',
      '.entry-preview',
    ])
      form.querySelectorAll(selector).forEach((node) => (node.hidden = true));
    form.elements.payer.closest('label').querySelector('.field-label').textContent = t('谁付的');
    if (!editing && !templateMode && !recurring)
      $('#dialog-title').textContent = t('记一笔家庭支出');
    const syncPayer = () => {
      form
        .querySelectorAll('[name="participant"]')
        .forEach((box) => (box.checked = box.value === form.elements.payer.value));
      if (splitType !== 'items') form.querySelector('[data-split="equal"]')?.click();
      preview();
    };
    form.elements.payer.addEventListener('change', syncPayer);
    syncPayer();
  }
  const capture = () => ({
    splitType,
    manualAmount: splitType === 'items' ? manualAmount : form.elements.amount.value,
    assignmentMember,
    participantTools: memberTools?.capture(),
    percentEdited: [...percentEdited],
    amountDraftInitialized,
    items: readItemDrafts(),
    adjustmentFields: readAdjustments(),
    receiptPaid: form.elements.receiptPaid?.value,
    receipts,
    fxDraft: fxEditor?.capture?.(),
    fields: Object.fromEntries(
      [
        'amount',
        'title',
        'category',
        'payer',
        'date',
        'note',
        'changeReason',
        'frequency',
        'startDate',
      ]
        .filter((name) => form.elements[name])
        .map((name) => [name, form.elements[name].value]),
    ),
    participants: selectedParticipants(),
    'data-share-units': draftValues('data-share-units'),
    'data-percent': draftValues('data-percent'),
    'data-share-amount': draftValues('data-share-amount'),
  });
  const baseline = JSON.stringify(capture());
  let writer,
    draftTouched = Boolean(recovered);
  if (context.draft) {
    const draft = context.draft;
    form
      .querySelector('.form-actions')
      .insertAdjacentHTML(
        'beforebegin',
        '<div class="entry-save-info form-hint"><p id="draft-save-status" role="status"></p></div>',
      );
    const status = $('#draft-save-status');
    status.after(saveSummary);
    if (recovered) status.textContent = t('已恢复草稿');
    const rawOptions = { ...options, initial: { ...initial, history: undefined } };
    writer = draftWriter(draft.store, draft.record || { key: draft.key }, (state, error) => {
      status.textContent =
        state === 'saved'
          ? t('草稿已保存在此设备')
          : state === 'saving'
            ? t('正在保存草稿…')
            : t(
                error?.message === '草稿已在另一个页面更新，请保留当前输入后重新打开。'
                  ? error.message
                  : '无法保存草稿，请先不要关闭页面。',
              );
    });
    saveDraft = (force = false) => {
      if (draftComplete || !form.isConnected) return writer.flush();
      const value = capture();
      if (force !== true && !draftTouched && JSON.stringify(value) === baseline)
        return writer.flush();
      draftTouched = true;
      return writer.save({
        key: draft.key,
        scope: draft.scope,
        options: rawOptions,
        attempt,
        form: value,
        title: value.fields.title || t('未命名账单'),
      });
    };
    form.addEventListener('input', saveDraft);
    form.addEventListener('change', saveDraft);
    form.querySelector('[data-action="close-dialog"]').textContent = t('稍后继续');
  }
  showAttempt();
  return { flush: saveDraft };
}
