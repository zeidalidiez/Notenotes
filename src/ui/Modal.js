import { focusableElements } from './InteractionState.js';

/**
 * Mount a transient dialog with focus containment and an Escape exit.
 * The returned function removes the dialog without running `onDismiss`.
 * Escape and a backdrop click run `onDismiss`, then tear the dialog down.
 * @param {HTMLElement} overlay
 * @param {{ initialFocus?: string, onDismiss?: () => void, closeOnBackdrop?: boolean, returnFocus?: Element | (() => Element | null | undefined) }} [options]
 * @returns {() => void}
 */
export function mountModal(overlay, { initialFocus, onDismiss, closeOnBackdrop = true, returnFocus } = {}) {
  const previousFocus = document.activeElement;
  const app = document.getElementById('app');
  const wasInert = app?.hasAttribute('inert');
  document.body.appendChild(overlay);
  app?.setAttribute('inert', '');
  let tornDown = false;
  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    overlay.remove();
    if (!wasInert) app?.removeAttribute('inert');
    const explicit = typeof returnFocus === 'function' ? returnFocus() : returnFocus;
    const target = explicit?.isConnected ? explicit : previousFocus;
    if (target?.isConnected) target.focus?.();
  };
  const dismiss = () => {
    onDismiss?.();
    teardown();
  };
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (event.key === 'Tab') {
      const elements = focusableElements(overlay);
      const index = elements.indexOf(document.activeElement);
      if (event.shiftKey ? index <= 0 : index === elements.length - 1) {
        event.preventDefault();
        elements[event.shiftKey ? elements.length - 1 : 0]?.focus();
      }
    }
  });
  if (closeOnBackdrop) {
    overlay.addEventListener('pointerdown', event => { if (event.target === overlay) dismiss(); });
  }
  (initialFocus ? overlay.querySelector(initialFocus) : focusableElements(overlay)[0])?.focus();
  return teardown;
}
