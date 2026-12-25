import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOverlayHistory } from '../public/scripts/overlay-history.mjs';

// A minimal browser: a list of entries, with popstate delivered through go().
function fixture() {
  const entries = [{ state: null, hash: '#overview' }],
    shown = [];
  let at = 0,
    overlays;
  const history = {
    get state() {
      return entries[at].state;
    },
    pushState(state) {
      entries.splice(++at, Infinity, { state, hash: entries[at - 1].hash });
    },
    back: () => go(-1),
  };
  const location = {
    href: 'http://localhost/app.html',
    get hash() {
      return entries[at].hash;
    },
  };
  function go(step) {
    if (!entries[at + step]) return;
    at += step;
    overlays.popped();
  }
  const overlay = (name) => ({
    isOpen: () => shown.includes(name),
    close: () => shown.splice(shown.indexOf(name), 1),
  });
  overlays = createOverlayHistory({
    overlays: [overlay('dialog'), overlay('receipt')],
    browser: () => ({ history, location }),
  });
  return {
    shown,
    go,
    hash: () => location.hash,
    open(name) {
      shown.push(name);
      overlays.opened();
    },
    visit(hash) {
      entries.splice(++at, Infinity, { state: null, hash });
      overlays.popped();
    },
  };
}

test('Back closes the dialog and stays on the page, then changes the page', () => {
  const f = fixture();
  f.visit('#expenses');
  f.open('dialog');
  f.go(-1);
  assert.deepEqual(f.shown, []);
  assert.equal(f.hash(), '#expenses');
  f.go(-1);
  assert.equal(f.hash(), '#overview');
});

test('Back closes a receipt first and keeps the dialog under it', () => {
  const f = fixture();
  f.open('dialog');
  f.open('receipt');
  f.go(-1);
  assert.deepEqual(f.shown, ['dialog']);
  f.go(-1);
  assert.deepEqual(f.shown, []);
  assert.equal(f.hash(), '#overview');
});

test('a dialog closed on the page needs no extra Back press', () => {
  const f = fixture();
  f.visit('#expenses');
  f.open('dialog');
  f.shown.length = 0;
  f.go(-1);
  assert.equal(f.hash(), '#overview');
});

test('dialogs reuse one entry, and going forward never bounces back', () => {
  const f = fixture();
  f.visit('#expenses');
  for (let i = 0; i < 3; i++) {
    f.open('dialog');
    f.shown.length = 0;
  }
  f.visit('#members');
  assert.equal(f.hash(), '#members');
  f.go(-1);
  assert.equal(f.hash(), '#expenses');
  f.go(1);
  assert.equal(f.hash(), '#members');
  f.go(-1);
  f.go(-1);
  assert.equal(f.hash(), '#overview');
});
