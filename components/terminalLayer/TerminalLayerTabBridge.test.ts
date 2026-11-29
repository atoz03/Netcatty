import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./TerminalLayerTabBridge.tsx', import.meta.url), 'utf8');

test('managed terminal opener is included in memoized view deps', () => {
  assert.match(source, /onOpenManagedTerminal: s\.onOpenManagedTerminal/);
  const depsIndex = source.indexOf('  }), [');
  assert.notEqual(depsIndex, -1);
  assert.notEqual(source.indexOf('s.onOpenManagedTerminal', depsIndex), -1);
});
