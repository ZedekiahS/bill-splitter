// Lets the browser's Back button close an open dialog before it changes page.
// Opening a dialog adds one history entry marked { overlay: depth }. Closing it
// with X, Escape or a save leaves that entry behind instead of calling
// history.back(), which is asynchronous and would race with the navigation that
// often follows a save. A leftover entry is reused by the next dialog, or
// skipped when the user goes back through it.
const depthOf = (history) => history?.state?.overlay || 0;

export function createOverlayHistory({ overlays, browser = () => globalThis }) {
  const init = browser();
  let depth = depthOf(init.history),
    hash = init.location?.hash || '';
  // Overlays are listed bottom to top; each has isOpen() and close().
  const open = () => overlays.filter((overlay) => overlay.isOpen());
  return {
    opened() {
      const { history, location } = browser();
      if (!history?.pushState) return;
      while (depthOf(history) < open().length)
        history.pushState({ overlay: depthOf(history) + 1 }, '', location.href);
      depth = depthOf(history);
      hash = location.hash;
    },
    // The app rewrote the current entry's address without navigating.
    replaced(nextHash) {
      hash = nextHash;
    },
    // Returns true when going back closed a dialog, so the page itself stays.
    popped() {
      const { history, location } = browser();
      const next = depthOf(history),
        showing = open();
      let closed = false;
      while (showing.length > next) {
        showing.pop().close();
        closed = true;
      }
      const leftover = !closed && next < depth && location.hash === hash;
      depth = next;
      hash = location.hash;
      if (leftover) history.back();
      return closed;
    },
  };
}
