// Members page: adding and editing members, member details and invitations.
import { publicUrl } from './api-config.mjs';
import { transferTargets } from './membership-view.mjs';
import { t } from './i18n.mjs';
import { memberBalances, refundedTotal } from './ledger-core.mjs';
import { settlementGroups } from './settlement-plans.mjs';
import {
  $,
  escape,
  demo,
  state,
  icon,
  money,
  member,
  memberName,
  owner,
  archived,
  activeExpenses,
  avatar,
  toast,
  errorMessage,
  heading,
  newExpenseButton,
} from './app-state.mjs';
import {
  setDialogRefresh,
  loadData,
  render,
  openDialog,
  closeDialog,
  errorSlot,
  finishSave,
  submitForm,
  confirmAction,
  refreshSnapshotOnly,
  copyText,
} from './app-shell.mjs';

export function membersView() {
  const claims = (state.snapshot.claims || []).filter(
    (c) =>
      c.status === 'pending' &&
      state.snapshot.invites.some(
        (i) =>
          i.id === c.inviteToken && i.status === 'open' && Date.parse(i.expiresAt) > Date.now(),
      ),
  );
  const uid = state.store.currentUser.uid;
  const canTransfer =
    owner() && !archived() && !demo && transferTargets(state.snapshot, uid).length > 0;
  const membershipAction = canTransfer
    ? `<button class="button secondary" data-action="transfer-ownership">${t('移交账本管理员')}</button>`
    : owner() || demo
      ? ''
      : `<button class="button secondary" data-action="leave-ledger">${t('退出账本')}</button>`;
  const actions = archived()
    ? membershipAction
    : `<button class="button secondary" data-action="new-member">${icon('plus')}${t('添加成员')}</button>${membershipAction}${newExpenseButton()}`;
  const rows = state.snapshot.members
    .map((m) => {
      const status = m.departedAt
        ? t('已退出')
        : m.status === 'inactive'
          ? t('已停用')
          : m.uid === state.snapshot.ledger.ownerUid
            ? t('账本管理员')
            : m.uid
              ? t('已加入')
              : t('临时成员');
      const temporary = !m.departedAt && !m.uid && !archived();
      const canEdit = temporary && (owner() || m.createdByUid === uid);
      const canInvite = temporary && owner() && m.status !== 'inactive';
      return `<div class="member-row spacious">${avatar(m.id)}
      <div class="member-info"><strong>${escape(m.name)}${m.uid === uid ? ` <span class="me-label">${t('我')}</span>` : ''}</strong><small>${status}</small></div>
      <button class="text-link" data-member-detail="${escape(m.id)}">${t('查看往来')}</button>
      ${canEdit ? `<button class="text-link" data-edit-member="${escape(m.id)}">${t('编辑')}</button>` : ''}
      ${canInvite ? `<button class="button secondary small-button" data-invite-member="${escape(m.id)}">${t(demo ? '预览邀请' : '邀请加入')}</button>` : ''}</div>`;
    })
    .join('');
  const list = `<section class="panel">${rows}</section>`;
  const title = heading(t('成员'), '', actions);
  if (!owner() || archived() || !claims.length) return title + list;
  const requests = claims
    .map((c) => {
      const invite = state.snapshot.invites.find((i) => i.id === c.inviteToken);
      return `<div class="claim-row"><p>${t('{name} 申请以「{member}」的身份加入', { name: `<strong>${escape(c.displayName)}</strong>`, member: escape(invite?.memberName || t('成员')) })}</p>
      <button class="button primary full-width" data-approve="${escape(c.inviteToken)}" data-uid="${escape(c.uid)}">${t('核对本人后批准')}</button>
      <button class="text-link" data-reject-claim="${escape(c.inviteToken)}" data-uid="${escape(c.uid)}">${t('拒绝申请')}</button></div>`;
    })
    .join('');
  return (
    title +
    `<div class="overview-grid members-grid">${list}<aside class="side-column"><section class="panel"><div class="section-heading"><h2>${t('加入申请')}</h2><span class="count-label">${claims.length}</span></div>${requests}</section></aside></div>`
  );
}
export function newMember() {
  openDialog(
    t('添加一位伙伴'),
    `<form id="member-form"><label class="form-field"><span class="field-label">${t('伙伴怎么称呼？')}</span><input class="form-input" name="name" maxlength="40" placeholder="${t('输入名字或熟悉的称呼')}" required autofocus></label><p class="form-hint">${t('添加后即可分账，无需对方注册。')}</p><p id="member-duplicate" class="form-hint" hidden>${t('已有同名成员；如果是同一个人，无需重复添加。')}</p>${errorSlot()}<div class="form-actions"><button type="button" class="button secondary" data-action="close-dialog">${t('完成')}</button><button class="button primary" type="submit">${t('添加成员')}</button></div></form>`,
  );
  $('#member-form input[name="name"]').addEventListener('input', (event) => {
    $('#member-duplicate').hidden = !state.snapshot.members.some(
      (m) => m.name.toLocaleLowerCase() === event.target.value.trim().toLocaleLowerCase(),
    );
  });
  $('#member-form').addEventListener('submit', (e) =>
    submitForm(e, async (data) => {
      await state.store.addMember(state.snapshot.ledger.id, data.get('name').trim());
      await loadData();
      toast(t('成员已添加，可以继续添加下一位。'));
      const input = $('#member-form input[name="name"]');
      input.value = '';
      input.focus();
    }),
  );
}
export function editMember(id) {
  const m = member(id);
  if (!m) return;
  const ledgerId = state.snapshot.ledger.id;
  openDialog(
    t('编辑临时成员'),
    `<form id="member-edit-form"><label class="form-field"><span class="field-label">${t('伙伴怎么称呼？')}</span><input class="form-input" name="name" value="${escape(m.name)}" maxlength="40" required autofocus></label>${errorSlot()}<div class="form-actions"><button type="button" class="text-link danger-link" id="member-remove">${t('移除误加成员')}</button><button type="submit" class="button primary">${t('保存名字')}</button></div></form>`,
  );
  $('#member-edit-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.renameMember(ledgerId, id, data.get('name').trim(), m.name);
      await finishSave(t('成员名字已更新。'));
    }),
  );
  $('#member-remove').addEventListener('click', () =>
    confirmAction(
      t('移除这位成员？'),
      t('仅可移除没有账目、模板和邀请的临时成员。'),
      t('移除'),
      () => state.store.removeMember(ledgerId, id),
      t('成员已移除。'),
    ),
  );
}
export function showMemberDetail(memberId) {
  const m = member(memberId);
  if (!m) return;
  const totals = memberBalances(state.snapshot).find((row) => row.memberId === memberId),
    groups = settlementGroups(activeExpenses()).filter(
      (row) => row.fromMemberId === memberId || row.toMemberId === memberId,
    );
  const incoming = groups
      .filter((row) => row.toMemberId === memberId)
      .reduce((n, row) => n + row.totalCents, 0),
    outgoing = groups
      .filter((row) => row.fromMemberId === memberId)
      .reduce((n, row) => n + row.totalCents, 0);
  const metrics = [
    [t('实际承担'), totals.shareCents],
    [t('已垫付'), totals.paidCents],
    [t('已收回'), totals.receivedCents],
    [t('已偿还'), totals.repaidCents],
    [t('待收回'), incoming],
    [t('待支付'), outgoing],
  ];
  const merchantRefunds = activeExpenses()
    .filter((e) => e.payerMemberId === memberId)
    .reduce((n, e) => n + refundedTotal(e), 0);
  if (merchantRefunds) metrics.splice(2, 0, [t('已收商家退款'), merchantRefunds]);
  openDialog(
    t('{name}的账目', { name: escape(m.name) }),
    `<dl class="member-totals">${metrics.map(([label, value]) => `<div><dt>${label}</dt><dd>${money(value)}</dd></div>`).join('')}</dl><h3>${t('与伙伴的往来')}</h3>${groups.length ? groups.map((row) => `<div class="settlement-line"><span>${escape(memberName(row.fromMemberId))} → ${escape(memberName(row.toMemberId))}</span><strong>${money(row.totalCents)}</strong></div>`).join('') : `<p class="muted">${t('没有待结往来')}</p>`}<div class="form-actions">${owner() && !archived() && !m.departedAt && m.uid !== state.snapshot.ledger.ownerUid ? `<button class="button secondary" data-member-status="${m.status === 'inactive' ? 'active' : 'inactive'}" data-member-id="${escape(m.id)}">${m.status === 'inactive' ? t('恢复成员') : t('停用成员')}</button>` : ''}<button class="button primary" id="member-expenses">${t('查看相关账单')}</button></div>`,
  );
  $('#member-expenses').addEventListener('click', () => {
    closeDialog();
    state.view = 'expenses';
    state.expenseTab = 'records';
    state.search = '';
    state.filter = 'all';
    state.expenseFilters = { memberId, memberRole: 'any', from: '', to: '', status: 'all' };
    location.hash = 'expenses';
    render();
  });
  setDialogRefresh(() => showMemberDetail(memberId));
}
export async function invitationDialog(memberId) {
  try {
    const token = await state.store.createInvite(state.snapshot.ledger.id, memberId),
      url = demo ? new URL('app.html', location.href) : publicUrl('app.html');
    url.search = '';
    if (demo) url.searchParams.set('demo', '1');
    url.searchParams.set('invite', token);
    const revoke = `<button class="text-link" data-revoke-invite="${escape(token)}">${t('撤销邀请')}</button>`;
    if (demo) {
      openDialog(
        t('预览邀请'),
        `<p>${t('仅可在此浏览器预览。要邀请朋友，请登录后新建共享账本。')}</p>${errorSlot()}
        <div class="form-actions">${revoke}<a class="button secondary" href="index.html">${t('登录建账')}</a><button class="button primary" id="preview-invite">${t('在本机预览')}</button></div>`,
      );
      $('#preview-invite').addEventListener('click', () =>
        window.open(url.href, '_blank', 'noopener'),
      );
    } else {
      openDialog(
        t('邀请「{name}」加入', { name: escape(memberName(memberId)) }),
        `<p>${t('只发给本人。你批准申请后，对方才能查看账目。')}</p><label class="form-field"><span class="field-label">${t('邀请链接')}</span><input class="form-input" id="invite-url" value="${escape(url.href)}" readonly></label>${errorSlot()}<div class="form-actions"><a class="button secondary" href="${escape(url.href)}" target="_blank" rel="noopener">${t('打开邀请')}</a>${revoke}<button class="button primary" id="copy-invite">${t('复制邀请链接')}</button></div>`,
      );
      $('#copy-invite').addEventListener('click', () =>
        copyText(url.href, t('邀请链接已复制，请自行发给本人。')),
      );
    }
    await refreshSnapshotOnly();
  } catch (e) {
    toast(errorMessage(e));
  }
}
