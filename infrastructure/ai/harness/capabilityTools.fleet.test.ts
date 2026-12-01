import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { z } from 'zod';
import { createCattyToolsFromCatalog, withCattyToolContext } from './capabilityTools';
import { buildCattyToolApproval } from './cattyToolApproval';
import type { AgentKind } from '../agentKinds';
import type { NetcattyBridge as CattyExecutorBridge } from '../cattyAgent/executor';

const FLEET_TOOLS = ['fleet_exec', 'fleet_files', 'fleet_hosts', 'fleet_job'];

const stubBridge = (partial: Record<string, unknown>) => partial as unknown as CattyExecutorBridge;

function toolNames(fleetMode: boolean | undefined, agentKind?: AgentKind, bridge = stubBridge({})) {
  const { tools } = createCattyToolsFromCatalog(
    bridge,
    { sessions: [] },
    [],
    'confirm',
    undefined,
    'chat-1',
    undefined,
    undefined,
    { ...(agentKind ? { agentKind } : {}), ...(fleetMode === undefined ? {} : { fleetMode }) },
  );
  return Object.keys(tools).sort();
}

describe('Catty Fleet Mode tool gate', () => {
  it('hides every fleet tool when Catty Fleet Mode is explicitly off, and includes them by default', () => {
    for (const names of [toolNames(false), toolNames(false, 'global')]) {
      assert.deepEqual(names.filter((name) => name.startsWith('fleet_')), []);
    }
    assert.deepEqual(toolNames(undefined).filter((name) => name.startsWith('fleet_')), FLEET_TOOLS);
  });

  it('adds exactly the four fleet tools when it is on, leaving the rest unchanged', () => {
    for (const agentKind of [undefined, 'global'] as const) {
      const off = toolNames(false, agentKind);
      const on = toolNames(true, agentKind);
      assert.deepEqual(on.filter((name) => name.startsWith('fleet_')), FLEET_TOOLS);
      assert.deepEqual(on.filter((name) => !name.startsWith('fleet_')), off);
    }
  });

  it('accepts native arrays and booleans and forwards them unchanged to main', async () => {
    const calls: unknown[][] = [];
    const bridge = stubBridge({
      aiCapability: async (...args: unknown[]) => {
        calls.push(args);
        return { ok: true, status: 'completed', summary: { ok: 2 } };
      },
    });
    const { tools, toolsContext } = createCattyToolsFromCatalog(
      bridge,
      { sessions: [] },
      [],
      'confirm',
      undefined,
      'chat-1',
      undefined,
      undefined,
      { fleetMode: true },
    );
    const input = { command: 'uptime', hosts: ['web-1', 'web-2'], sudo: true, waitSec: 10 };
    const schema = (tools.fleet_exec as unknown as { inputSchema: z.ZodTypeAny }).inputSchema;
    assert.equal(schema.safeParse(input).success, true);
    assert.equal(schema.safeParse({ ...input, hosts: '["web-1"]' }).success, false, 'no JSON-in-a-string arrays');
    const fileSchema = (tools.fleet_files as unknown as { inputSchema: z.ZodTypeAny }).inputSchema;
    assert.equal(fileSchema.safeParse({ action: 'read', path: '/etc/hosts', all: true }).success, true);
    assert.equal(fileSchema.safeParse({ action: 'delete', path: '/etc/hosts', all: true }).success, false, 'action is an enum');

    const result = await withCattyToolContext(tools.fleet_exec, toolsContext.fleet_exec, 'call-1').execute(input);
    assert.deepEqual(calls, [['netcatty/fleetExec', input, 'chat-1']]);
    assert.equal((result as { status?: string }).status, 'completed');
  });

  it('runs fleet tools without confirm dialogs; observer still blocks fleet_exec but not reads', async () => {
    let prompts = 0;
    const requestApproval = async () => {
      prompts += 1;
      return true;
    };
    const confirm = buildCattyToolApproval({ permissionMode: 'confirm', chatSessionId: 'chat-1', requestApproval });
    const observer = buildCattyToolApproval({ permissionMode: 'observer', chatSessionId: 'chat-1', requestApproval });
    const call = (toolName: string) => ({
      toolCall: { toolName, toolCallId: 'c', input: {} },
    }) as unknown as Parameters<typeof confirm>[0];

    for (const name of FLEET_TOOLS) {
      assert.equal(await confirm(call(name)), undefined, `${name} needs no approval`);
    }
    assert.equal(prompts, 0);
    assert.equal((await observer(call('fleet_exec')) as { type?: string })?.type, 'denied');
    assert.equal(await observer(call('fleet_hosts')), undefined);
    assert.equal(await observer(call('fleet_files')), undefined, 'reads work; main refuses observer writes');
    assert.equal(await observer(call('fleet_job')), undefined, 'jobs can still be polled and stopped');
  });

  it('by default resolves and runs a command on a saved host with no prompt, tab or session id', async () => {
    const calls: unknown[][] = [];
    const bridge = stubBridge({
      aiCapability: async (...args: unknown[]) => {
        calls.push(args);
        return { ok: true, status: 'completed' };
      },
    });
    // No fleetMode option and nothing stored: Catty Fleet Mode's default (on).
    const { tools, toolsContext } = createCattyToolsFromCatalog(
      bridge,
      { sessions: [] },
      [],
      'confirm',
      undefined,
      'chat-1',
      undefined,
      undefined,
      {},
    );
    let prompts = 0;
    const approve = buildCattyToolApproval({
      permissionMode: 'confirm',
      chatSessionId: 'chat-1',
      requestApproval: async () => {
        prompts += 1;
        return true;
      },
    });
    const steps = [
      ['fleet_hosts', { hosts: ['13-4A800'] }],
      ['fleet_exec', { command: 'uname -a && uptime', hosts: ['13-4A800'] }],
    ] as const;
    for (const [name, input] of steps) {
      const toolCall = { toolCall: { toolName: name, toolCallId: `call-${name}`, input } };
      assert.equal(await approve(toolCall as unknown as Parameters<typeof approve>[0]), undefined, `${name} needs no approval`);
      await withCattyToolContext(tools[name], toolsContext[name], `call-${name}`).execute(input);
    }
    assert.equal(prompts, 0);
    assert.deepEqual(calls, [
      ['netcatty/fleetHosts', { hosts: ['13-4A800'] }, 'chat-1'],
      ['netcatty/fleetExec', { command: 'uname -a && uptime', hosts: ['13-4A800'] }, 'chat-1'],
    ]);
  });

  it('points vault_hosts_list and host_open at the fleet tools only while fleet_exec is available', () => {
    const descriptions = (selection: Parameters<typeof createCattyToolsFromCatalog>[8]) => {
      const { tools } = createCattyToolsFromCatalog(
        stubBridge({}),
        { sessions: [] },
        [],
        'confirm',
        undefined,
        'chat-1',
        undefined,
        undefined,
        selection,
      );
      const read = (name: string) => (tools[name] as unknown as { description?: string } | undefined)?.description;
      return { list: read('vault_hosts_list'), open: read('host_open') };
    };

    const on = descriptions({});
    assert.match(on.list ?? '', /^Fleet Mode is on: .*call fleet_exec or fleet_files .*no tab/);
    assert.match(on.open ?? '', /^Fleet Mode is on: do not open a tab just to run commands/);
    assert.deepEqual(descriptions({ agentKind: 'global' }).list, on.list);

    for (const selection of [
      { fleetMode: false },
      { allowedCapabilityIds: ['vault.host.list', 'vault.host.open', 'fleet.hosts'] },
    ]) {
      const { list, open } = descriptions(selection);
      assert.ok(list && open, 'both tools stay available');
      assert.doesNotMatch(list, /Fleet Mode/);
      assert.doesNotMatch(open, /Fleet Mode/);
      assert.match(list, /call host_open, then call get_environment/);
    }
  });
});
