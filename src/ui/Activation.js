/** Keep low-latency pointer actions accessible to native keyboard/AT clicks. */
export function onActivate(element, handler) {
  if (!element) return;
  const activate = (event) => {
    // pointerdown handlers often call preventDefault(), which blocks the
    // browser from focusing the clicked control. Focus it first so dialogs
    // can return there.
    if (document.activeElement !== element) element.focus?.();
    handler(event);
  };
  element.addEventListener('pointerdown', activate);
  element.addEventListener('click', event => {
    if (event.detail === 0) activate(event);
  });
}

export function isNativeControl(target) {
  return Boolean(target?.closest?.('button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="slider"]'));
}

export function isDialogTarget(target) {
  const dialog = target?.closest?.('[role="dialog"], [aria-modal="true"]');
  if (!dialog || dialog.hasAttribute?.('data-performance-surface')) return false;
  return true;
}
