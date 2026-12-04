import test from 'node:test';
import assert from 'node:assert/strict';

import { isDialogTarget } from '../../src/ui/Activation.js';
import { mountModal } from '../../src/ui/Modal.js';

function element() {
  const listeners = new Map();
  const node = {
    id: '',
    attributes: {},
    children: [],
    isConnected: true,
    focusCount: 0,
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    removeAttribute(name) { delete this.attributes[name]; },
    appendChild(child) { this.children.push(child); return child; },
    remove() { this.isConnected = false; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    querySelector(selector) {
      const want = selector.startsWith('#') ? selector.slice(1) : '';
      const walk = (current) => {
        if (want && current.id === want) return current;
        for (const child of current.children || []) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(node);
    },
    focus() {
      this.focusCount += 1;
      document.activeElement = this;
    },
    closest(selector) {
      if (selector.includes('dialog') && (this.getAttribute('role') === 'dialog' || this.hasAttribute('aria-modal'))) return this;
      return null;
    },
  };
  node.listeners = listeners;
  return node;
}

test('mountModal hides the app, focuses the requested control, and restores the opener', (t) => {
  const app = element();
  const opener = element();
  const overlay = element();
  const field = element();
  field.id = 'bpm-modal-input';
  overlay.children.push(field);
  document.activeElement = opener;

  const originalGetElementById = document.getElementById;
  document.getElementById = (id) => id === 'app' ? app : null;
  t.after(() => {
    document.getElementById = originalGetElementById;
    document.activeElement = null;
  });

  let dismissed = 0;
  const teardown = mountModal(overlay, {
    initialFocus: '#bpm-modal-input',
    onDismiss: () => { dismissed += 1; },
  });

  assert.equal(app.getAttribute('inert'), '');
  assert.equal(field.focusCount, 1);

  teardown();
  assert.equal(dismissed, 0);
  assert.equal(app.hasAttribute('inert'), false);
  assert.equal(opener.focusCount, 1);
  assert.equal(overlay.isConnected, false);
});

test('mountModal returns focus to an explicit opener when the previous element is gone', (t) => {
  const app = element();
  const stale = element();
  stale.isConnected = false;
  const opener = element();
  const overlay = element();
  document.activeElement = stale;
  const originalGetElementById = document.getElementById;
  document.getElementById = (id) => id === 'app' ? app : null;
  t.after(() => {
    document.getElementById = originalGetElementById;
    document.activeElement = null;
  });

  const teardown = mountModal(overlay, { returnFocus: opener });
  teardown();

  assert.equal(opener.focusCount, 1);
  assert.equal(stale.focusCount, 0);
});

test('Escape dismisses a modal and a second teardown does not repeat it', (t) => {
  const app = element();
  const overlay = element();
  document.activeElement = element();
  const originalGetElementById = document.getElementById;
  document.getElementById = (id) => id === 'app' ? app : null;
  t.after(() => {
    document.getElementById = originalGetElementById;
    document.activeElement = null;
  });

  let dismissed = 0;
  const teardown = mountModal(overlay, { onDismiss: () => { dismissed += 1; } });
  overlay.listeners.get('keydown')({
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {},
  });
  teardown();

  assert.equal(dismissed, 1);
  assert.equal(app.hasAttribute('inert'), false);
});

test('Stage performance surfaces do not swallow instrument keys', () => {
  const stage = element();
  stage.setAttribute('role', 'dialog');
  stage.setAttribute('aria-modal', 'true');
  stage.setAttribute('data-performance-surface', '');
  const button = element();
  button.closest = () => stage;

  assert.equal(isDialogTarget(button), false);
  assert.equal(isDialogTarget({ closest: () => null }), false);

  const dialog = element();
  dialog.setAttribute('role', 'dialog');
  assert.equal(isDialogTarget({ closest: () => dialog }), true);
});
