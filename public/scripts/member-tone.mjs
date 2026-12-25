// Gives each member one avatar colour that stays the same on every page. Tones
// follow the order people were added, so adding someone never recolours others.
const TONES = 6;
const addedAt = (member) => member.createdAt?.toMillis?.() ?? (Date.parse(member.createdAt) || 0);
export function memberTone(members = [], id) {
  const order = [...members].sort(
    (a, b) => addedAt(a) - addedAt(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const index = order.findIndex((member) => member.id === id);
  return index < 0 ? 0 : index % TONES;
}
