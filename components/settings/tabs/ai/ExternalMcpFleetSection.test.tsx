import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useState } from 'react';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/settings' });
for (const key of [
  'window',
  'document',
  'DocumentFragment',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'NodeFilter',
  'MutationObserver',
  'CustomEvent',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'FocusEvent',
  'getComputedStyle',
  'localStorage',
] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
  cancelAnimationFrame: clearTimeout,
});

const pushedPolicies: Array<Record<string, unknown>> = [];
let cancelResult: { ok: boolean; cancelledJobs?: number; cancelledRequests?: number; error?: string } = {
  ok: true,
  cancelledJobs: 2,
  cancelledRequests: 1,
};
(dom.window as unknown as { netcatty: unknown }).netcatty = {
  aiMcpSetFleetPolicy: async (policy: Record<string, unknown>) => {
    pushedPolicies.push(policy);
    return { ok: true };
  },
  aiMcpCancelFleetOperations: async () => cancelResult,
};

const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../../../../application/i18n/I18nProvider');
const { ExternalMcpFleetSection, FleetBlocklistEditor } = await import('./ExternalMcpFleetSection');
const { CattyFleetModeCard } = await import('./CattyFleetModeCard');
const {
  STORAGE_KEY_AI_CATTY_FLEET_MODE,
  STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE,
} = await import('../../../../infrastructure/config/storageKeys');

async function render(node: React.ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<I18nProvider locale="en">{node}</I18nProvider>);
  });
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function setInputValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function rows(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll<HTMLInputElement>('[data-testid="fleet-blocklist-rows"] input'));
}

test.beforeEach(() => {
  dom.window.localStorage.clear();
  pushedPolicies.length = 0;
});

test('blocklist editor keeps a half-typed regex as a draft and saves only valid patterns', async () => {
  const saved: string[][] = [];
  let setExternal: (next: string[]) => void = () => {};
  function Harness() {
    const [patterns, setPatterns] = useState<string[]>(['mkfs\\.']);
    setExternal = setPatterns;
    return (
      <FleetBlocklistEditor
        patterns={patterns}
        onChange={(next) => {
          saved.push(next);
          setPatterns(next);
        }}
        onReset={() => setPatterns(['default-pattern'])}
      />
    );
  }
  const view = await render(<Harness />);
  try {
    await setInputValue(rows(view.container)[0], 'dd\\s+(');
    assert.deepEqual(saved.at(-1), [], 'an invalid pattern is not saved');
    assert.equal(rows(view.container).length, 1, 'but its row stays for editing');
    assert.equal(rows(view.container)[0].value, 'dd\\s+(');
    assert.equal(rows(view.container)[0].getAttribute('aria-invalid'), 'true');

    await setInputValue(rows(view.container)[0], 'dd\\s+(if|of)=');
    assert.deepEqual(saved.at(-1), ['dd\\s+(if|of)=']);
    assert.equal(rows(view.container)[0].getAttribute('aria-invalid'), null);

    const add = Array.from(view.container.querySelectorAll('button')).find((button) => button.textContent?.includes('Add'));
    assert.ok(add, 'add button');
    const savesBeforeAdd = saved.length;
    await click(add);
    assert.equal(rows(view.container).length, 2);
    assert.equal(saved.length, savesBeforeAdd, 'an empty new row is not a save');

    await click(view.container.querySelector('[aria-label="Remove pattern 1"]')!);
    assert.deepEqual(saved.at(-1), []);
    assert.equal(rows(view.container).length, 1);

    await act(async () => setExternal(['from-another-window']));
    assert.deepEqual(rows(view.container).map((input) => input.value), ['from-another-window']);

    const reset = Array.from(view.container.querySelectorAll('button')).find((button) => button.textContent?.includes('Reset'));
    assert.ok(reset, 'reset button');
    await click(reset);
    assert.deepEqual(rows(view.container).map((input) => input.value), ['default-pattern']);
  } finally {
    await view.unmount();
  }
});

test('External MCP Fleet Mode toggle defaults on, toggles off/on, warns, and reports after main has the policy', async () => {
  let policyChanged = 0;
  const view = await render(<ExternalMcpFleetSection onPolicyChanged={() => { policyChanged += 1; }} />);
  try {
    const toggle = view.container.querySelector('[role="switch"]');
    assert.ok(toggle, 'fleet mode switch');
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    assert.ok(view.container.querySelector('[data-testid="external-mcp-fleet-warning"]'));

    await click(toggle);
    assert.equal(dom.window.localStorage.getItem(STORAGE_KEY_AI_EXTERNAL_MCP_FLEET_MODE), 'false');
    assert.equal(toggle.getAttribute('aria-checked'), 'false');
    assert.ok(!view.container.querySelector('[data-testid="external-mcp-fleet-warning"]'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(policyChanged, 1);
    assert.equal(pushedPolicies.at(-1)?.externalFleetMode, false);
    assert.equal(pushedPolicies.at(-1)?.cattyFleetMode, true);
  } finally {
    await view.unmount();
  }
});

test('Stop all fleet operations reports the counts or the failure', async () => {
  const view = await render(<ExternalMcpFleetSection />);
  try {
    const stop = () => Array.from(view.container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Stop all fleet operations'));
    assert.ok(stop(), 'stop button');
    await click(stop()!);
    assert.match(view.container.querySelector('[role="status"]')?.textContent ?? '', /2.*1/);

    cancelResult = { ok: false, error: 'worker gone' };
    await click(stop()!);
    assert.match(view.container.querySelector('[role="alert"]')?.textContent ?? '', /worker gone/);
  } finally {
    cancelResult = { ok: true, cancelledJobs: 2, cancelledRequests: 1 };
    await view.unmount();
  }
});

test('Catty Fleet Mode toggle defaults on and toggles off cleanly', async () => {
  const view = await render(<CattyFleetModeCard />);
  try {
    const toggle = view.container.querySelector('[role="switch"]');
    assert.ok(toggle, 'catty fleet switch');
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    assert.ok(view.container.querySelector('[data-testid="catty-fleet-warning"]'));
    await click(toggle);
    assert.equal(dom.window.localStorage.getItem(STORAGE_KEY_AI_CATTY_FLEET_MODE), 'false');
    assert.ok(!view.container.querySelector('[data-testid="catty-fleet-warning"]'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(pushedPolicies.at(-1)?.cattyFleetMode, false);
  } finally {
    await view.unmount();
  }
});
