// Invitation page shown when the app opens with ?invite=<token>.
import { apiRequest } from './api-store.mjs';
import { t } from './i18n.mjs';
import { $, escape, params, demo, state, icon, toast, errorMessage } from './app-state.mjs';
import { loadData, errorSlot, submitForm, replaceUrl } from './app-shell.mjs';

const invitedBy = (invite) =>
  t(
    invite.inviterName
      ? '{inviter} 邀请你以「{member}」的身份加入账本「{ledger}」。'
      : '你受邀以「{member}」的身份加入账本「{ledger}」。',
    {
      inviter: `<strong>${escape(invite.inviterName)}</strong>`,
      member: `<strong>${escape(invite.memberName)}</strong>`,
      ledger: `<strong>${escape(invite.ledgerTitle)}</strong>`,
    },
  );
// Someone opening an invitation before signing in sees who sent it and what it is for.
export async function showSignedOutInvitation(token) {
  const main = $('#main-content');
  main.innerHTML = `<div class="loading-state" role="status">${t('正在读取邀请…')}</div>`;
  let invite;
  try {
    invite = await apiRequest(`/api/invites/${encodeURIComponent(token)}/preview`);
  } catch (error) {
    const advice =
      error.code === 'invite_archived' ? '' : `<p>${t('请向账本管理员索取新的邀请链接。')}</p>`;
    main.innerHTML = `<section class="panel invite-page"><h1>${t('无法使用这份邀请')}</h1><p>${escape(errorMessage(error))}</p>${advice}<a class="button secondary" href="index.html">${t('登录账号')}</a></section>`;
    return;
  }
  const next = encodeURIComponent(location.pathname + location.search);
  main.innerHTML = `<div class="invite-page"><span class="invite-emblem">${icon('people')}</span><h1>${t('邀请你一起记账')}</h1><p>${invitedBy(invite)}</p><section class="panel"><h2>${t('先注册或登录')}</h2><p>${t('登录后提交申请，{name} 批准后即可一起记账。', { name: escape(invite.inviterName || t('账本管理员')) })}</p><div class="invite-actions"><a class="button primary full-width" href="index.html?signup=1&amp;next=${next}">${t('注册后申请加入')}</a><a class="button secondary full-width" href="index.html?next=${next}">${t('已有账号，登录')}</a></div></section></div>`;
}
export async function showInvitation(token) {
  try {
    state.invitation = await state.store.getInvite(token);
  } catch (error) {
    state.invitation = null;
    if (demo) {
      $('#main-content').innerHTML =
        `<section class="panel invite-page"><h1>${t('无法使用这份邀请')}</h1><p>${t('请在生成邀请的浏览器中预览，并确认邀请仍然有效。')}</p><a class="button secondary" href="app.html?demo=1">${t('返回体验账本')}</a></section>`;
      return;
    }
    $('#main-content').innerHTML =
      `<section class="panel invite-page"><h1>${t('无法使用这份邀请')}</h1><p>${escape(errorMessage(error))}</p><p>${t('请向账本管理员索取新的邀请链接。')}</p><a class="button secondary" href="app.html">${t('返回我的账本')}</a></section>`;
    return;
  }
  const invite = state.invitation;
  if (
    invite.alreadyMember ||
    (invite.status === 'accepted' && invite.acceptedUid === state.store.currentUser.uid)
  ) {
    state.inviteAccepted = true;
    state.claimSubmitted = false;
    params.delete('invite');
    const url = new URL(location.href);
    url.searchParams.delete('invite');
    replaceUrl(url);
    await loadData(invite.ledgerId);
    toast(t('申请已获批准，欢迎加入。'));
    return;
  }
  state.claimSubmitted = invite.claimStatus === 'pending';
  renderInvitation(token);
}
export function renderInvitation(token) {
  $('#primary-nav').innerHTML = '';
  $('#mobile-nav').innerHTML = '';
  const invite = state.invitation;
  const rejected = invite.claimStatus === 'rejected';
  const content = rejected
    ? `<p>${t('加入申请未通过，请联系账本管理员核对身份。')}</p>`
    : state.claimSubmitted
      ? `<h2>${t('加入申请已提交')}</h2><p>${t('请等待账本管理员确认。批准后，用同一账号打开账本即可。')}</p>`
      : `<h2>${t('确认这是我')}</h2><p>${t('管理员批准后，你才能查看和记录账目。')}</p>
        <form id="claim-form"><label class="form-field"><span class="field-label">${t('你的称呼')}</span><input class="form-input" name="name" maxlength="40" value="${escape(state.store.currentUser.displayName || '')}" required></label>${errorSlot()}<button type="submit" class="button primary full-width">${t('申请加入')}</button></form>`;
  $('#main-content').innerHTML =
    `<div class="invite-page"><span class="invite-emblem">${icon('people')}</span><h1>${t('申请加入账本')}</h1><p>${invitedBy(invite)}</p><section class="panel">${content}</section>${demo ? '' : `<a class="text-link" href="app.html">${t('返回我的账本')}</a>`}</div>`;
  if (rejected || state.claimSubmitted) return;
  $('#claim-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.claimInvite(token, { displayName: data.get('name').trim() });
      state.claimSubmitted = true;
      renderInvitation(token);
    }),
  );
}
