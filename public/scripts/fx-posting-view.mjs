import { t } from './i18n.mjs';
import {
  parseMoney,
  formatMoney,
  expenseDebts,
  consumptionShares,
  previewFxPosting,
} from './ledger-core.mjs';
import { grossExpenseAmount, requiresFxConfirmation } from './fx-posting.mjs';
import { paymentSubmission } from './payment-submission.mjs';

export function openFxPosting(
  state,
  expenseId,
  { openDialog, submitForm, finishSave, canReceive, escape },
) {
  const { snapshot, store } = state;
  const { id: ledgerId, currency } = snapshot.ledger;
  let expense = snapshot.expenses.find((e) => e.id === expenseId);
  const attempt = paymentSubmission(store, ledgerId, expenseId, 'fx', 'postFxCharge');
  if (!expense?.fx || (!attempt.pending && (expense.status !== 'active' || !canReceive(expense))))
    return;
  const money = (cents) => formatMoney(cents, currency);
  const label = () => t(attempt.pending ? '核实上次操作' : '登记实际扣款');
  const operation = openDialog(
    t('登记实际扣款'),
    `<form id="fx-posting-form">
    <p>${escape(expense.title)} · ${t('原折算金额')} ${money(expense.amountCents)}</p>
    <label class="form-field"><span class="field-label">${t('实际扣款总额')} · ${escape(currency)}</span>
    <input class="form-input" name="amount" inputmode="decimal" required autofocus></label>
    <label class="form-field"><span class="field-label">${t('调整说明')}</span>
    <input class="form-input" name="reason" maxlength="300" required></label>
    <p class="form-hint">${t('差额按原消费份额分配。已发生的转账保留。')}</p>
    <div id="fx-posting-preview" aria-live="polite"></div>
    <label class="form-hint" id="fx-confirmation" hidden><input type="checkbox" name="confirmAmount"> <span></span></label>
    <p class="form-error" id="form-error" role="alert" hidden></p>
    <div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('取消')}</button>
    <button type="submit" class="button primary">${label()}</button></div></form>`,
    '',
    false,
    { endOnLeave: true },
  );
  const current = () =>
    operation.isCurrent() && state.store === store && state.snapshot?.ledger.id === ledgerId;
  const form = operation.element.querySelector('#fx-posting-form');
  const { amount, reason, confirmAmount } = form.elements;
  const confirmation = form.querySelector('#fx-confirmation');
  const submit = form.querySelector('[type="submit"]'),
    preview = form.querySelector('#fx-posting-preview');
  const amountCents = () => parseMoney(amount.value, { allowZero: true });
  const name = (id) => snapshot.members.find((m) => m.id === id)?.name || t('成员');
  function update() {
    let confirmCents;
    amount.readOnly = reason.readOnly = Boolean(attempt.pending);
    if (attempt.pending) {
      const pending = attempt.pending.payload;
      amount.value = `${Math.floor(pending.amountCents / 100)}.${String(pending.amountCents % 100).padStart(2, '0')}`;
      reason.value = pending.reason;
      preview.textContent = t('保存结果待核实，将核对上次提交的实际扣款。');
    } else {
      try {
        const posted = previewFxPosting(expense, amountCents());
        if (requiresFxConfirmation(expense.amountCents, posted.fxPosting.amountCents)) {
          confirmCents = posted.fxPosting.amountCents;
          confirmation.querySelector('span').textContent =
            confirmCents === 0
              ? t('实际扣款为零会把每个人的消费份额归零。我已核对银行账单，确认没有扣款。')
              : t('实际扣款与原折算金额相差至少 20%。我已核对银行账单，确认扣款为 {amount}。', {
                  amount: money(confirmCents),
                });
        }
        const debts = expenseDebts(posted);
        const rows = Object.entries(consumptionShares(posted)).map(
          ([id, cents]) => `${name(id)} · ${money(cents)}`,
        );
        const transfers = debts.map(
          (d) => `${name(d.fromMemberId)} → ${name(d.toMemberId)} · ${money(d.amountCents)}`,
        );
        preview.innerHTML = `<p>${t('本次差额')} <strong>${money(posted.fxPosting.amountCents - grossExpenseAmount(expense))}</strong></p>
          <p>${t('每个人的份额')} · ${escape(rows.join(' / '))}</p>
          <p>${t('待结清')} · ${escape(transfers.join(' / ') || t('没有待结往来'))}</p>`;
      } catch (error) {
        preview.textContent = amount.value ? t(error.message) : '';
      }
    }
    confirmAmount.required = confirmCents !== undefined;
    confirmation.hidden = !confirmAmount.required;
    const confirmValue = confirmAmount.required ? String(confirmCents) : '';
    if (confirmAmount.value !== confirmValue) confirmAmount.checked = false;
    confirmAmount.value = confirmValue;
    submit.textContent = submit.dataset.label = label();
  }
  form.addEventListener('input', update);
  update();
  form.addEventListener('submit', (event) => {
    if (!operation.canSubmit(form)) {
      event.preventDefault();
      return;
    }
    return submitForm(
      event,
      async () => {
        const payload = attempt.pending?.payload || {
          expenseId,
          expectedVersion: expense.version || 1,
          amountCents: amountCents(),
          reason: reason.value.trim(),
          ...(confirmAmount.required && confirmAmount.checked
            ? { confirmedAmountCents: Number(confirmAmount.value) }
            : {}),
        };
        if (!attempt.pending) {
          previewFxPosting(expense, payload.amountCents);
          if (
            requiresFxConfirmation(expense.amountCents, payload.amountCents) &&
            payload.confirmedAmountCents !== payload.amountCents
          )
            throw new Error('请按银行账单核对并确认本次实际扣款金额。');
        }
        try {
          await attempt.submit(payload);
        } catch (error) {
          if (current() && !attempt.pending && (error.status === 409 || error.statusCode === 409)) {
            const latest = (await store.loadLedger(ledgerId)).expenses.find(
              (e) => e.id === expenseId,
            );
            if (latest) expense = latest;
            confirmAmount.checked = false;
          }
          if (current()) update();
          throw error;
        }
        await finishSave(t('实际扣款已登记。'), ledgerId, current);
      },
      current,
    );
  });
}
