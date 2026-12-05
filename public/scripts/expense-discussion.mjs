import { t } from './i18n.mjs';
import { reactionEmojis, threadFor, commentLimits } from './expense-comments.mjs';

const when = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

export function discussionMarkup(
  snapshot,
  expenseId,
  { escape, memberName, myMemberId, isOwner, canWrite },
) {
  const { comments, reactions } = threadFor(snapshot, expenseId),
    counts = new Map(reactions.map((r) => [r.emoji, r.memberIds]));
  const reactionBar = reactionEmojis
    .filter((emoji) => canWrite || counts.has(emoji))
    .map((emoji) => {
      const ids = counts.get(emoji) || [],
        mine = ids.includes(myMemberId),
        names = ids.map(memberName).join('、');
      return `<button type="button" class="reaction-chip${mine ? ' is-mine' : ''}" data-react="${emoji}" aria-pressed="${mine}" ${canWrite ? '' : 'disabled'} title="${escape(names)}" aria-label="${escape(t('{emoji} {count}人', { emoji, count: ids.length }))}">${emoji}${ids.length ? `<span>${ids.length}</span>` : ''}</button>`;
    })
    .join('');
  const list = comments
    .map((c) =>
      c.deletedAt
        ? `<li class="comment-row is-deleted"><small>${t('评论已删除')}</small></li>`
        : `<li class="comment-row"><div class="comment-head"><strong>${escape(memberName(c.memberId))}</strong><small>${escape(when(c.createdAt))}</small>${canWrite && (c.memberId === myMemberId || isOwner) ? `<button type="button" class="text-link danger-link" data-delete-comment="${escape(c.id)}">${t('删除')}</button>` : ''}</div><p>${escape(c.text)}</p></li>`,
    )
    .join('');
  const form = canWrite
    ? `<form class="comment-form" data-comment-form><label class="sr-only" for="comment-text">${t('写评论')}</label><textarea class="form-input" id="comment-text" name="text" rows="2" maxlength="${commentLimits.length}" placeholder="${t('有疑问或补充？在这里说一句')}" required></textarea><button class="button secondary small-button" type="submit">${t('发送')}</button></form>`
    : '';
  return `<section class="expense-discussion" aria-label="${t('评论与回应')}"><h3>${t('评论与回应')}</h3><div class="reaction-bar">${reactionBar}</div>${list ? `<ul class="comment-list">${list}</ul>` : ''}${form}<p class="form-hint" role="status" data-discussion-status></p></section>`;
}

// Unsent text survives the dialog re-rendering after a refresh.
const drafts = new Map();

export function mountDiscussion(root, { store, ledgerId, expenseId, reload, errorMessage }) {
  const section = root?.querySelector?.('.expense-discussion');
  if (!section) return;
  const status = section.querySelector('[data-discussion-status]'),
    form = section.querySelector('[data-comment-form]'),
    key = `${ledgerId}:${expenseId}`;
  if (form) {
    form.elements.text.value = drafts.get(key) || '';
    form.elements.text.addEventListener('input', () => drafts.set(key, form.elements.text.value));
  }
  let busy = false;
  async function run(action) {
    if (busy) return;
    busy = true;
    section.setAttribute('aria-busy', 'true');
    status.textContent = '';
    try {
      await action();
      await reload();
    } catch (error) {
      if (section.isConnected) status.textContent = errorMessage(error);
    } finally {
      busy = false;
      section.removeAttribute('aria-busy');
    }
  }
  section.addEventListener('click', (event) => {
    const react = event.target.closest('[data-react]'),
      remove = event.target.closest('[data-delete-comment]');
    if (react) void run(() => store.toggleReaction(ledgerId, expenseId, react.dataset.react));
    if (remove) void run(() => store.deleteComment(ledgerId, remove.dataset.deleteComment));
  });
  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = form.elements.text.value.trim();
    if (!text) return;
    void run(async () => {
      await store.addComment(ledgerId, expenseId, text);
      drafts.delete(key);
      form.elements.text.value = '';
    });
  });
}
