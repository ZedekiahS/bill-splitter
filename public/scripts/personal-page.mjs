// My spending page and the project statistics report (both use the
// consumption report), plus the shortcut to the personal ledger.
import { consumptionRows } from './expense-analytics.mjs';
import { mountConsumption } from './consumption-view.mjs';
import { t } from './i18n.mjs';
import {
  $,
  escape,
  state,
  reportConfigs,
  localDate,
  toast,
  errorMessage,
  heading,
} from './app-state.mjs';
import {
  autoSync,
  reportGeneration,
  bumpReportGeneration,
  trackSaving,
  dialogs,
  loadData,
} from './app-shell.mjs';
import { newExpense, showExpense } from './expense-dialogs.mjs';
import { newLedger } from './ledger-settings.mjs';

export function consumptionShell(personal) {
  return (
    heading(
      t(personal ? '我的消费' : '项目统计'),
      personal ? t('按自己实际承担的金额，回看每一笔消费。') : escape(state.snapshot.ledger.title),
      personal
        ? `<button class="button secondary" data-action="personal-ledger">${t('记日常开销')}</button>`
        : `<button class="button secondary" data-view="overview">${t('返回总览')}</button>`,
    ) +
    `<div id="consumption-report" aria-busy="true"><p role="status">${t('正在读取消费记录…')}</p></div>`
  );
}
export async function renderConsumption(suppliedData) {
  const target = $('#consumption-report'),
    store = state.store,
    snapshot = state.snapshot,
    isPersonal = state.view === 'personal',
    key = isPersonal ? 'personal' : 'project',
    reportVersion = reportGeneration;
  const valid = () =>
    target.isConnected && state.store === store && reportVersion === reportGeneration;
  try {
    const data =
      suppliedData ??
      (isPersonal
        ? await store.personalConsumption()
        : {
            projects: [snapshot.ledger],
            rows: consumptionRows(snapshot),
            mineRows: consumptionRows(snapshot, { uid: store.currentUser.uid, personal: true }),
          });
    if (!valid()) return;
    if (!isPersonal && reportConfigs.project.ledger !== snapshot.ledger.id)
      reportConfigs.project = { ledger: snapshot.ledger.id, currency: snapshot.ledger.currency };
    mountConsumption(target, {
      data,
      personal: isPersonal,
      config: reportConfigs[key],
      today: localDate(),
      members: isPersonal
        ? []
        : snapshot.members.map((m) => ({
            ...m,
            rows: consumptionRows(snapshot, { memberId: m.id, personal: true }),
          })),
      onReloadBudgets: async () => (await store.personalConsumption()).budgets || [],
      onSaveBudget: async (payload, requestKey) => {
        trackSaving(1);
        bumpReportGeneration();
        try {
          await store.savePersonalBudget(payload, requestKey);
          return (await store.personalConsumption()).budgets || [];
        } finally {
          trackSaving(-1);
          if (state.store === store) bumpReportGeneration();
          autoSync?.wake();
        }
      },
      onBudgetSettled: () => {
        if (
          state.store === store &&
          state.view === 'personal' &&
          $('#consumption-report')?.getAttribute('aria-busy') === 'true'
        ) {
          bumpReportGeneration();
          renderConsumption();
        }
      },
      onInclusion: async (id, included) => {
        trackSaving(1);
        bumpReportGeneration();
        try {
          await store.setAnalyticsInclusion(id, included);
        } finally {
          trackSaving(-1);
          if (state.store === store) {
            bumpReportGeneration();
            // A return visit may be awaiting a report we just invalidated. Replace that
            // read even on failed writes: unchanged revisions cannot wake it via polling.
            // The original mounted view handles its own save result and inline error.
            const currentTarget = $('#consumption-report');
            if (
              state.view === 'personal' &&
              currentTarget !== target &&
              currentTarget?.getAttribute('aria-busy') === 'true'
            )
              renderConsumption();
          }
          autoSync?.wake();
        }
      },
      onOpen: async (row) => {
        try {
          if (row.ledgerId !== state.snapshot?.ledger.id) await loadData(row.ledgerId);
          showExpense(row.expenseId);
        } catch (error) {
          toast(errorMessage(error));
        }
      },
    });
  } catch (error) {
    if (valid())
      target.innerHTML = `<p class="form-error" role="alert">${escape(errorMessage(error))}</p><button class="button secondary" data-action="refresh">${t('重试')}</button>`;
  } finally {
    if (valid()) {
      target.removeAttribute('aria-busy');
      // Resume polling even after a failed foreground read; supplied sync data does
      // not wake its own scheduler again. Discarded requests must not release it.
      if (isPersonal && suppliedData === undefined) autoSync?.wake();
    }
  }
}
export async function personalLedger() {
  const operation = dialogs.begin(),
    store = state.store,
    isCurrent = () => operation.isCurrent() && store === state.store;
  try {
    // A cancelled continuation may still have created the ledger on the server.
    const ledgers = await store.listLedgers();
    if (!isCurrent()) return;
    state.ledgers = ledgers;
    const personal = ledgers.find(
      (l) =>
        l.projectType === 'personal' &&
        l.ownerUid === store.currentUser.uid &&
        l.status !== 'archived',
    );
    if (personal) {
      state.view = 'overview';
      const loaded = await loadData(personal.id, isCurrent);
      if (loaded && isCurrent()) await newExpense();
    } else newLedger('personal', { continueEntry: true });
  } catch (error) {
    if (isCurrent()) toast(errorMessage(error));
  }
}
