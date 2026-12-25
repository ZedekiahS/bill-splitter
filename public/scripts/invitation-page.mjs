// Invitation page shown when the app opens with ?invite=<token>.
import { apiRequest } from './api-store.mjs';
import { t } from './i18n.mjs';
import { $, escape, params, demo, state, icon, toast, errorMessage } from './app-state.mjs';
import { loadData, errorSlot, submitForm, replaceUrl } from './app-shell.mjs';

const invitedBy = (invite) =>
  t(
    invite.inviterName
      ? '{inviter} 邀请你认领「{member}」，加入账本「{ledger}」。'
      : '你受邀认领「{member}」，加入 {ledger}。',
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
  main.innerHTML = `<div class="invite-page"><span class="invite-emblem">${icon('people')}</span><h1>${t('邀请你一起记账')}</h1><p>${invitedBy(invite)}</p><section class="panel"><h2>${t('先注册或登录')}</h2><p>${t('进来后提交认领，{name} 确认是你本人，就能一起看账和记账。', { name: escape(invite.inviterName || t('账本管理员')) })}</p><div class="invite-actions"><a class="button primary full-width" href="index.html?signup=1&amp;next=${next}">${t('注册并加入')}</a><a class="button secondary full-width" href="index.html?next=${next}">${t('已有账号，登录')}</a></div></section></div>`;
}
export async function showInvitation(token) {
  try {
    state.invitation = await state.store.getInvite(token);
  } catch (error) {
    state.invitation = null;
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
    toast(t('认领已批准，欢迎加入共同账本。'));
    return;
  }
  state.claimSubmitted = invite.claimStatus === 'pending';
  renderInvitation(token);
}
export function renderInvitation(token) {
  $('#primary-nav').innerHTML = '';
  $('#mobile-nav').innerHTML = '';
  const invite = state.invitation;
  $('#main-content').innerHTML =
    `<div class="invite-page"><span class="invite-emblem">${icon('people')}</span><h1>${t('这是你们共同的账本。')}</h1><p>${invitedBy(invite)}</p><section class="panel"><h2>${t('先确认是你本人')}</h2><p>${t('申请认领后，账本管理员会核对你的账号。批准前，你无法查看账目。')}</p><form id="claim-form"><label class="form-field"><span class="field-label">${t('向创建者说明你的称呼')}</span><input class="form-input" name="name" maxlength="40" value="${escape(state.store.currentUser.displayName || '')}" required></label>${errorSlot()}<button type="submit" class="button primary full-width">${t('提交认领申请')}</button></form></section>${demo ? '' : `<a class="text-link" href="app.html">${t('返回我的账本')}</a>`}</div>`;
  if (invite.claimStatus === 'rejected') {
    $('#claim-form').innerHTML = `<p>${t('认领申请未通过，请联系账本管理员核对身份。')}</p>`;
    return;
  }
  if (state.claimSubmitted) {
    $('#claim-form').innerHTML =
      `<div class="notice"><h3>${t('认领申请已提交')}</h3><p>${t('请等待账本管理员确认。批准后，用同一账号打开账本即可。')}</p></div>`;
    return;
  }
  $('#claim-form').addEventListener('submit', (event) =>
    submitForm(event, async (data) => {
      await state.store.claimInvite(token, { displayName: data.get('name').trim() });
      state.claimSubmitted = true;
      $('#claim-form').innerHTML =
        `<div class="notice"><h3>${t('认领申请已提交')}</h3><p>${t('请等待账本管理员确认。批准后，用同一账号打开账本即可。')}</p></div>`;
    }),
  );
}
