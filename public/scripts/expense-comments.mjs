import { fail } from './domain-error.mjs';
import { randomId as newId } from './random-id.mjs';

export const reactionEmojis = ['👍', '✅', '❤️', '😂', '😮', '🙏'];
export const commentLimits = { length: 500, perExpense: 200 };

function author(state, id, user) {
  const entry = Object.entries(state.members[id] || {}).find(([, m]) => m.uid === user.uid);
  if (!entry) throw fail('你还不是该账本成员。认领申请须由管理员批准。', 403);
  return entry[0];
}
function expenseFor(state, id, expenseId) {
  const expense = state.expenses[id]?.[expenseId];
  if (!expense) throw fail('费用不存在。');
  return expense;
}

export function addComment(state, id, user, at, expenseId, body) {
  expenseFor(state, id, expenseId);
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text || text.length > commentLimits.length)
    throw fail(`评论不能为空，且不能超过 ${commentLimits.length} 个字。`);
  const comments = ((state.comments ||= {})[id] ||= {});
  if (
    Object.values(comments).filter((c) => c.expenseId === expenseId).length >=
    commentLimits.perExpense
  )
    throw fail('这笔账单的评论已达上限。');
  const commentId = newId();
  comments[commentId] = {
    expenseId,
    memberId: author(state, id, user),
    text,
    createdAt: at,
    deletedAt: null,
  };
  return commentId;
}

export function deleteComment(state, id, user, at, commentId) {
  const comment = state.comments?.[id]?.[commentId];
  if (!comment || comment.deletedAt) throw fail('这条评论已删除或不存在。');
  const mine = state.members[id][comment.memberId]?.uid === user.uid;
  if (!mine && state.ledgers[id].ownerUid !== user.uid)
    throw fail('只有评论者或账本管理员可以删除评论。', 403);
  comment.text = '';
  comment.deletedAt = at;
}

export function toggleReaction(state, id, user, expenseId, emoji) {
  expenseFor(state, id, expenseId);
  if (!reactionEmojis.includes(emoji)) throw fail('不支持这个表情。');
  const memberId = author(state, id, user),
    byExpense = ((state.reactions ||= {})[id] ||= {}),
    byEmoji = (byExpense[expenseId] ||= {}),
    list = byEmoji[emoji] || [];
  const next = list.includes(memberId) ? list.filter((m) => m !== memberId) : [...list, memberId];
  if (next.length) byEmoji[emoji] = next;
  else delete byEmoji[emoji];
  if (!Object.keys(byEmoji).length) delete byExpense[expenseId];
  return next.includes(memberId);
}

// Snapshot rows: deleted comments stay as placeholders so a thread keeps its shape.
export function commentRows(state, id) {
  return Object.entries(state.comments?.[id] || {})
    .map(([commentId, c]) => ({ id: commentId, ...c }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}
export function reactionRows(state, id) {
  return structuredClone(state.reactions?.[id] || {});
}

export function threadFor(snapshot, expenseId) {
  return {
    comments: (snapshot.comments || []).filter((c) => c.expenseId === expenseId),
    reactions: Object.entries(snapshot.reactions?.[expenseId] || {})
      .filter(([emoji]) => reactionEmojis.includes(emoji))
      .map(([emoji, memberIds]) => ({ emoji, memberIds })),
  };
}
export function commentCount(snapshot, expenseId) {
  return (snapshot.comments || []).filter((c) => c.expenseId === expenseId && !c.deletedAt).length;
}
