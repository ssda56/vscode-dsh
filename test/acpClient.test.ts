import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, PermissionDecider, PermissionDecision, PermissionRequest } from '../src/protocol/agentClient.js';
import { AcpClient } from '../src/protocol/acpClient.js';

async function establishNoCap(client: AcpClient, next: () => Promise<any>, send: (data: object) => void) {
  const action = client.newSession('D:/demo');
  const frame = await next();
  send({ id: frame.id, result: { sessionId: 's1' } });
  return action;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fixture(decide?: PermissionDecider) {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new AcpClient(input, output, decide);
  const queued: any[] = [];
  const waiters: Array<(message: any) => void> = [];
  const frames: any[] = [];
  let buffer = '';
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        const message = JSON.parse(line);
        frames.push(message);
        const waiter = waiters.shift();
        if (waiter) waiter(message); else queued.push(message);
      }
      index = buffer.indexOf('\n');
    }
  });
  const next = (): Promise<any> => {
    const message = queued.shift();
    if (message) return Promise.resolve(message);
    return new Promise(resolve => waiters.push(resolve));
  };
  const send = (data: object) => { input.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n'); };
  const request = (id: number, method: string, params: object) => send({ id, method, params });
  const establish = async (sessionId = 's1', kind: 'new' | 'resume' = 'new') => {
    const action = kind === 'new'
      ? client.newSession('D:/demo')
      : client.resumeSession(sessionId, 'D:/demo');
    const frame = await next();
    expect(frame.method).toBe(kind === 'new' ? 'session/new' : 'session/resume');
    send({ id: frame.id, result: kind === 'new' ? { sessionId } : {} });
    return action;
  };
  const permission = (options: object[], sessionId = 's1', id = 42) => {
    request(id, 'session/request_permission', {
      sessionId, toolCall: { toolCallId: 'tool-1' }, options,
    });
  };
  const permissionOptions = [
    { kind: 'allow_once', optionId: 'opaque-A', name: 'Allow' },
    { kind: 'reject_once', optionId: 'opaque-R', name: 'Reject' },
  ];
  return { client, input, next, send, frames, establish, permission, permissionOptions };
}

describe('official ACP adapter', () => {
  it('negotiates ACP v1, maps capabilities, and normalizes split UTF-8 updates', async () => {
    const { client, input, next, send } = fixture();
    const ready = client.initialize({ name: 'test', version: '0' });
    const init = await next();
    expect(init).toMatchObject({ method: 'initialize', params: { protocolVersion: 1, clientInfo: { name: 'test', version: '0' } } });
    send({ id: init.id, result: {
      protocolVersion: 1,
      agentInfo: { name: 'dsh', version: '0' },
      agentCapabilities: {
        sessionCapabilities: { list: {}, resume: {}, close: {} },
        promptCapabilities: { image: true },
      },
    } });
    expect(await ready).toEqual({
      agentName: 'dsh',
      capabilities: { list: true, resume: true, close: true, image: true },
    });
    const update = new Promise<AgentEvent>(resolve => {
      const off = client.onUpdate(event => { off(); resolve(event); });
    });
    const payload = Buffer.from(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk', messageId: 'm1',
          content: { type: 'text', text: '你好' }, _meta: { secret: 'drop' },
        },
        _meta: { secret: 'drop' },
      },
    }) + '\n');
    const cut = payload.indexOf('你') + 1;
    input.write(payload.subarray(0, cut)); input.write(payload.subarray(cut));
    expect(await update).toEqual({
      sessionId: 's1', kind: 'message',
      payload: { role: 'agent', messageId: 'm1', content: { type: 'text', text: '你好' } },
    });
    client.close();
  });

  it('rejects an unsupported ACP protocol version', async () => {
    const { client, next, send } = fixture();
    const ready = client.initialize({ name: 'test', version: '0' });
    const init = await next();
    send({ id: init.id, result: { protocolVersion: 2 } });
    await expect(ready).rejects.toThrow('Unsupported ACP version');
    client.close();
  });

  it('maps session pages and grouped/flat config options into extension types', async () => {
    const { client, next, send } = fixture();
    const listing = client.listSessions('D:/demo', 'cursor-1');
    const listFrame = await next();
    expect(listFrame).toMatchObject({ method: 'session/list', params: { cwd: 'D:/demo', cursor: 'cursor-1' } });
    send({ id: listFrame.id, result: {
      sessions: [{
        sessionId: 's1', cwd: 'D:/demo', title: 'Saved', updatedAt: '2026-01-01',
        additionalDirectories: ['D:/extra'], _meta: { secret: 'drop' },
      }],
      nextCursor: 'next', _meta: { secret: 'drop' },
    } });
    expect(await listing).toEqual({
      sessions: [{ sessionId: 's1', cwd: 'D:/demo', title: 'Saved', updatedAt: '2026-01-01' }],
      nextCursor: 'next',
    });
    const creating = client.newSession('D:/demo');
    const createFrame = await next();
    send({ id: createFrame.id, result: {
      sessionId: 's1',
      configOptions: [
        {
          id: 'model', name: 'Model', description: 'Route', category: 'model', type: 'select',
          currentValue: '["deepseek","flash"]',
          options: [{
            group: 'deepseek', name: 'DeepSeek',
            options: [
              { value: '["deepseek","flash"]', name: 'Flash', description: 'Fast' },
              { value: '["deepseek","pro"]', name: 'Pro' },
            ],
          }],
        },
        {
          id: 'reasoning_effort', name: 'Reasoning', category: 'thought_level', type: 'select',
          currentValue: 'off',
          options: [{ value: 'off', name: 'Off' }, { value: 'high', name: 'High' }],
        },
        { id: 'flag', name: 'Flag', type: 'boolean', currentValue: true },
      ],
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code', description: 'Coding' }] },
      _meta: { secret: 'drop' },
    } });
    expect(await creating).toEqual({
      sessionId: 's1',
      configOptions: [
        {
          id: 'model', name: 'Model', description: 'Route', category: 'model', type: 'select',
          currentValue: '["deepseek","flash"]',
          choices: [
            { value: '["deepseek","flash"]', name: 'Flash', description: 'Fast', group: { id: 'deepseek', name: 'DeepSeek' } },
            { value: '["deepseek","pro"]', name: 'Pro', group: { id: 'deepseek', name: 'DeepSeek' } },
          ],
        },
        {
          id: 'reasoning_effort', name: 'Reasoning', category: 'thought_level', type: 'select',
          currentValue: 'off', choices: [{ value: 'off', name: 'Off' }, { value: 'high', name: 'High' }],
        },
        { id: 'flag', name: 'Flag', type: 'boolean', currentValue: true },
      ],
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code', description: 'Coding' }] },
    });
    client.close();
  });

  it('forwards opaque config values and maps the returned config options', async () => {
    const { client, next, send, establish } = fixture();
    await establish();
    const setting = client.setConfigOption('s1', 'reasoning_effort', 'high');
    const first = await next();
    expect(first).toMatchObject({
      method: 'session/set_config_option',
      params: { sessionId: 's1', configId: 'reasoning_effort', value: 'high' },
    });
    expect(first.params).not.toHaveProperty('type');
    send({ id: first.id, result: { configOptions: [{
      id: 'reasoning_effort', name: 'Reasoning', type: 'select', currentValue: 'high',
      options: [{ value: 'high', name: 'High' }],
    }] } });
    expect(await setting).toEqual([{
      id: 'reasoning_effort', name: 'Reasoning', type: 'select', currentValue: 'high',
      choices: [{ value: 'high', name: 'High' }],
    }]);
    const toggling = client.setConfigOption('s1', 'flag', true);
    const second = await next();
    expect(second).toMatchObject({
      method: 'session/set_config_option',
      params: { sessionId: 's1', configId: 'flag', value: true, type: 'boolean' },
    });
    send({ id: second.id, result: { configOptions: [{
      id: 'flag', name: 'Flag', type: 'boolean', currentValue: true,
    }] } });
    expect(await toggling).toEqual([{ id: 'flag', name: 'Flag', type: 'boolean', currentValue: true }]);
    client.close();
  });

  it('maps prompt blocks and stop reasons to extension types', async () => {
    const { client, next, send } = fixture();
    const prompting = client.prompt('s1', [
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'AA==', mimeType: 'image/png' },
    ]);
    const frame = await next();
    expect(frame).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 's1', prompt: [
        { type: 'text', text: 'hello' },
        { type: 'image', data: 'AA==', mimeType: 'image/png' },
      ] },
    });
    send({ id: frame.id, result: { stopReason: 'refusal', _meta: { secret: 'drop' } } });
    expect(await prompting).toEqual({ stopReason: 'refusal' });
    client.close();
  });

  it('keeps tool call updates sparse and strips SDK-only fields', async () => {
    const { client, input } = fixture();
    const events: AgentEvent[] = [];
    client.onUpdate(event => events.push(event));
    const update = (value: object) => input.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: value },
    }) + '\n');
    update({
      sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run', kind: 'execute',
      status: 'in_progress', rawInput: { command: 'echo hi' },
      locations: [{ path: 'D:/demo/a.ts', line: 2 }], _meta: { secret: 'drop' },
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({
      sessionId: 's1', kind: 'tool_call',
      payload: {
        toolCallId: 'tool-1', title: 'Run', kind: 'execute', status: 'in_progress',
        rawInput: { command: 'echo hi' }, locations: [{ path: 'D:/demo/a.ts', line: 2 }],
      },
    });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', _meta: { secret: 'drop' } });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toEqual({
      sessionId: 's1', kind: 'tool_call_update',
      payload: { toolCallId: 'tool-1', status: 'completed' },
    });
    expect(events[1]!.payload).not.toHaveProperty('title');
    expect(JSON.stringify(events)).not.toContain('secret');
    client.close();
  });

  it.each([['allow_once', 'opaque-A'], ['reject_once', 'opaque-R']] as const)(
    'maps %s to the actual offered option ID', async (decision, optionId) => {
      let seen: PermissionRequest | undefined;
      let signal: AbortSignal | undefined;
      const decide = vi.fn((request: PermissionRequest, abort: AbortSignal) => {
        seen = request; signal = abort; return decision;
      });
      const { client, next, permission, permissionOptions, establish } = fixture(decide);
      await establish();
      const response = next();
      permission(permissionOptions);
      expect(await response).toMatchObject({
        id: 42, result: { outcome: { outcome: 'selected', optionId } },
      });
      expect(seen).toMatchObject({
        sessionId: 's1', toolCallId: 'tool-1', options: ['allow_once', 'reject_once'],
      });
      expect(seen?.requestId).toMatch(UUID);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(seen)).not.toContain('opaque-');
      expect(JSON.stringify(seen)).not.toContain('_meta');
      client.close();
    });

  it('cancels without a decider and never auto-approves', async () => {
    const { client, next, permission, permissionOptions } = fixture();
    const response = next();
    permission(permissionOptions);
    expect(await response).toMatchObject({ id: 42, result: { outcome: { outcome: 'cancelled' } } });
    client.close();
  });

  it('rejects unknown sessions and accepts a resumed session', async () => {
    const decide = vi.fn(() => 'allow_once' as const);
    const { client, next, permission, permissionOptions, establish } = fixture(decide);
    const unknown = next();
    permission(permissionOptions, 'unknown');
    expect(await unknown).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(decide).not.toHaveBeenCalled();
    await establish('s2', 'resume');
    const resumed = next();
    permission(permissionOptions, 's2');
    expect(await resumed).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'opaque-A' } },
    });
    expect(decide).toHaveBeenCalledOnce();
    client.close();
  });

  it('does not guess among multiple options of the same kind', async () => {
    const request: PermissionRequest[] = [];
    const decide = vi.fn((value: PermissionRequest) => { request.push(value); return 'allow_once' as const; });
    const { client, next, permission, establish } = fixture(decide);
    await establish();
    const response = next();
    permission([
      { kind: 'allow_once', optionId: 'opaque-A1', name: 'Allow A' },
      { kind: 'allow_once', optionId: 'opaque-A2', name: 'Allow B' },
      { kind: 'reject_once', optionId: 'opaque-R', name: 'Reject' },
    ]);
    expect(await response).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(request[0]?.options).toEqual(['reject_once']);
    const noChoice = vi.fn(() => 'allow_once' as const);
    const second = fixture(noChoice);
    await second.establish();
    const cancelled = second.next();
    second.permission([
      { kind: 'allow_once', optionId: 'opaque-A1', name: 'Allow A' },
      { kind: 'allow_once', optionId: 'opaque-A2', name: 'Allow B' },
      { kind: 'reject_once', optionId: 'opaque-R1', name: 'Reject 1' },
      { kind: 'reject_once', optionId: 'opaque-R2', name: 'Reject 2' },
    ]);
    expect(await cancelled).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(noChoice).not.toHaveBeenCalled();
    client.close(); second.client.close();
  });

  it('cancels when allow and reject options share the same option ID', async () => {
    const decide = vi.fn(() => 'allow_once' as const);
    const { client, next, permission, establish } = fixture(decide);
    await establish();
    const response = next();
    permission([
      { kind: 'allow_once', optionId: 'shared-id', name: 'Allow' },
      { kind: 'reject_once', optionId: 'shared-id', name: 'Reject' },
    ]);
    expect(await response).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(decide).not.toHaveBeenCalled();
    client.close();
  });

  it('checks optionId uniqueness across all kinds before filtering, including allow_always/reject_always', async () => {
    const collisions: Array<Array<{ kind: string; optionId: string; name: string }>> = [
      [
        { kind: 'allow_once', optionId: 'dup-id', name: 'Allow once' },
        { kind: 'allow_always', optionId: 'dup-id', name: 'Allow always' },
        { kind: 'reject_once', optionId: 'opaque-R', name: 'Reject' },
      ],
      [
        { kind: 'allow_once', optionId: 'opaque-A', name: 'Allow' },
        { kind: 'reject_always', optionId: 'dup-id', name: 'Reject always' },
        { kind: 'reject_once', optionId: 'dup-id', name: 'Reject once' },
      ],
      [
        { kind: 'allow_always', optionId: 'dup-id', name: 'Allow always' },
        { kind: 'reject_always', optionId: 'dup-id', name: 'Reject always' },
        { kind: 'allow_once', optionId: 'opaque-A', name: 'Allow' },
      ],
      [
        { kind: 'allow_always', optionId: 'dup-id', name: 'Allow always' },
        { kind: 'allow_once', optionId: 'opaque-A', name: 'Allow' },
        { kind: 'reject_once', optionId: 'dup-id', name: 'Reject' },
      ],
    ];
    for (let i = 0; i < collisions.length; i++) {
      const decide = vi.fn(() => 'allow_once' as const);
      const f = fixture(decide);
      await f.establish();
      const response = f.next();
      f.permission(collisions[i]!, 's1', 100 + i);
      expect(await response).toMatchObject({
        id: 100 + i, result: { outcome: { outcome: 'cancelled' } },
      });
      expect(decide).not.toHaveBeenCalled();
      f.client.close();
    }

    // Distinct optionIds across non-one-shot kinds do not block valid one-shot choices.
    const decide = vi.fn(() => 'allow_once' as const);
    const ok = fixture(decide);
    await ok.establish();
    const response = ok.next();
    ok.permission([
      { kind: 'allow_always', optionId: 'always-A', name: 'Allow always' },
      { kind: 'allow_once', optionId: 'opaque-A', name: 'Allow' },
      { kind: 'reject_always', optionId: 'always-R', name: 'Reject always' },
      { kind: 'reject_once', optionId: 'opaque-R', name: 'Reject' },
    ]);
    expect(await response).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'opaque-A' } },
    });
    expect(decide).toHaveBeenCalledOnce();
    ok.client.close();
  });

  it('cancels a pending decision on stop and ignores a late answer', async () => {
    let finish!: (decision: PermissionDecision) => void;
    const decide = vi.fn(() => new Promise<PermissionDecision>(resolve => { finish = resolve; }));
    const { client, next, frames, permission, permissionOptions, establish } = fixture(decide);
    await establish();
    const responses = (async () => [await next(), await next()])();
    permission(permissionOptions);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    await client.cancel('s1');
    expect(await responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'session/cancel', params: { sessionId: 's1' } }),
      expect.objectContaining({ id: 42, result: { outcome: { outcome: 'cancelled' } } }),
    ]));
    finish('allow_once');
    await vi.waitFor(() => expect(frames.filter(frame => frame.id === 42)).toHaveLength(1));
    expect(frames.some(frame => frame.result?.outcome?.outcome === 'selected')).toBe(false);
    client.close();
  });

  it('cancels when the decider returns an invalid decision such as deny', async () => {
    const decide = vi.fn(() => 'deny' as unknown as PermissionDecision);
    const { client, next, permission, permissionOptions, establish } = fixture(decide);
    await establish();
    const response = next();
    permission(permissionOptions);
    expect(await response).toMatchObject({ id: 42, result: { outcome: { outcome: 'cancelled' } } });
    client.close();
  });

  it('assigns distinct request IDs and settles concurrent requests independently', async () => {
    const pending = new Map<string, (decision: PermissionDecision) => void>();
    const decide = vi.fn((request: PermissionRequest) => new Promise<PermissionDecision>(resolve => {
      pending.set(request.requestId, resolve);
    }));
    const { client, next, permission, permissionOptions, establish } = fixture(decide);
    await establish();
    const responses = [next(), next()];
    permission(permissionOptions, 's1', 41);
    permission(permissionOptions, 's1', 42);
    await vi.waitFor(() => expect(pending.size).toBe(2));
    const ids = [...pending.keys()];
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toMatch(UUID);
    pending.get(ids[0]!)!('allow_once');
    pending.get(ids[1]!)!('reject_once');
    expect(await Promise.all(responses)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 41, result: { outcome: { outcome: 'selected', optionId: 'opaque-A' } } }),
      expect.objectContaining({ id: 42, result: { outcome: { outcome: 'selected', optionId: 'opaque-R' } } }),
    ]));
    client.close();
  });

  it('fails closed for a permission request after closeSession', async () => {
    const decide = vi.fn(() => 'allow_once' as const);
    const { client, next, send, permission, permissionOptions, establish } = fixture(decide);
    await establish();
    const closing = client.closeSession('s1');
    const closeFrame = await next();
    send({ id: closeFrame.id, result: {} });
    await closing;
    const response = next();
    permission(permissionOptions);
    expect(await response).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(decide).not.toHaveBeenCalled();
    client.close();
  });

  it('rejects pending requests on EOF', async () => {
    const { client, input, next } = fixture();
    const frame = next();
    const result = client.newSession('D:/demo');
    await frame;
    input.end();
    await expect(result).rejects.toThrow();
  });

  it('drain uses session/cancel fallback when close capability is unsupported and close when supported', async () => {
    const { client, next, send } = fixture();
    const ready = client.initialize({ name: 'test', version: '0' });
    const init = await next();
    send({ id: init.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } } });
    await ready;
    await establishNoCap(client, next, send);
    const drained = client.drain();
    const cancelFrame = await next();
    expect(cancelFrame).toMatchObject({ method: 'session/cancel', params: { sessionId: 's1' } });
    await drained;
    const closeFrame = next();
    client.close();
    void closeFrame.catch(() => {});

    const closeCap = fixture();
    const ready2 = closeCap.client.initialize({ name: 'test', version: '0' });
    const init2 = await closeCap.next();
    closeCap.send({ id: init2.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
    await ready2;
    await establishNoCap(closeCap.client, closeCap.next, closeCap.send);
    const drained2 = closeCap.client.drain();
    const closeReq = await closeCap.next();
    expect(closeReq).toMatchObject({ method: 'session/close', params: { sessionId: 's1' } });
    closeCap.send({ id: closeReq.id, result: {} });
    await drained2;
    closeCap.client.close();
  });

});

describe('P2 permission decider cancelled outcome and correlated tool summaries', () => {
  function emitToolUpdate(input: PassThrough, sessionId: string, update: object) {
    input.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: { sessionId, update },
    }) + '\n');
  }
  function sendPermission(send: (data: object) => void, id: number, sessionId: string, toolCallId: string, options: object[]) {
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId }, options } });
  }

  it('honors an explicit cancelled result from PermissionDecider without selecting an option', async () => {
    const decide = vi.fn(() => 'cancelled' as const);
    const { client, next, permission, permissionOptions, establish } = fixture(decide);
    await establish();
    const response = next();
    permission(permissionOptions);
    expect(await response).toMatchObject({ id: 42, result: { outcome: { outcome: 'cancelled' } } });
    expect(decide).toHaveBeenCalledOnce();
    client.close();
  });

  it('merges tool_call and sparse tool_call_update by (sessionId, toolCallId) into a redacted summary', async () => {
    const seen: PermissionRequest[] = [];
    const decide = vi.fn((req: PermissionRequest) => { seen.push(req); return 'allow_once' as const; });
    const { client, input, next, send, establish, permissionOptions } = fixture(decide);
    await establish('s1');
    await establish('s2', 'resume');

    emitToolUpdate(input, 's1', {
      sessionUpdate: 'tool_call', toolCallId: 't-merge', title: 'write', kind: 'edit',
      rawInput: { file_path: 'D:/demo/src/a.ts', content: 'SECRET_FILE_BODY_MUST_NOT_LEAK' },
    });
    emitToolUpdate(input, 's2', {
      sessionUpdate: 'tool_call', toolCallId: 't-merge', title: 'other session write',
      rawInput: { file_path: 'D:/other/wrong.ts' },
    });
    emitToolUpdate(input, 's1', {
      sessionUpdate: 'tool_call_update', toolCallId: 't-merge', status: 'in_progress',
      rawInput: { sandbox_permissions: 'danger-full-access', justification: 'escalate\nfor test' },
    });

    const response = next();
    sendPermission(send, 77, 's1', 't-merge', permissionOptions);
    expect(await response).toMatchObject({ id: 77, result: { outcome: { outcome: 'selected', optionId: 'opaque-A' } } });
    expect(seen).toHaveLength(1);
    const summary = seen[0]!.tool!;
    expect(summary).toMatchObject({
      toolCallId: 't-merge', title: 'write', kind: 'edit',
      paths: ['D:/demo/src/a.ts'], sandboxPermissions: 'danger-full-access', justification: 'escalate for test',
    });
    expect(JSON.stringify(seen[0])).not.toContain('SECRET_FILE_BODY_MUST_NOT_LEAK');
    expect(JSON.stringify(seen[0])).not.toContain('opaque-');
    expect(JSON.stringify(seen[0])).not.toContain('optionId');
    client.close();
  });

  it('redacts secrets and bounds command length in the correlated summary', async () => {
    const seen: PermissionRequest[] = [];
    const decide = vi.fn((req: PermissionRequest) => { seen.push(req); return 'reject_once' as const; });
    const { client, input, next, send, establish, permissionOptions } = fixture(decide);
    await establish();
    emitToolUpdate(input, 's1', {
      sessionUpdate: 'tool_call', toolCallId: 't-cmd', title: 'Run command', kind: 'execute',
      rawInput: { command: 'deploy token=supersecretvalue123 ' + 'x'.repeat(2000) },
    });
    const response = next();
    sendPermission(send, 78, 's1', 't-cmd', permissionOptions);
    await response;
    const command = seen[0]!.tool?.command ?? '';
    expect(command.length).toBeLessThanOrEqual(800);
    expect(command).not.toContain('supersecretvalue123');
    client.close();
  });

  it('omits summary for uncorrelated toolCallIds, bounds the cache, and clears it on closeSession', async () => {
    const seen: PermissionRequest[] = [];
    const decide = vi.fn((req: PermissionRequest) => { seen.push(req); return 'reject_once' as const; });
    const { client, input, next, send, establish, permissionOptions } = fixture(decide);
    await establish();

    const uncorrelated = next();
    sendPermission(send, 80, 's1', 'never-seen', permissionOptions);
    await uncorrelated;
    expect(seen[0]!.tool).toBeUndefined();

    for (let i = 0; i < 150; i++) {
      emitToolUpdate(input, 's1', {
        sessionUpdate: 'tool_call', toolCallId: 't-' + i, title: 'write', rawInput: { file_path: 'src/f' + i + '.ts' },
      });
    }
    const evicted = next();
    sendPermission(send, 81, 's1', 't-0', permissionOptions);
    await evicted;
    expect(seen[1]!.tool).toBeUndefined();

    const newest = next();
    sendPermission(send, 82, 's1', 't-149', permissionOptions);
    await newest;
    expect(seen[2]!.tool?.paths).toEqual(['src/f149.ts']);

    const closing = client.closeSession('s1');
    const closeFrame = await next();
    send({ id: closeFrame.id, result: {} });
    await closing;
    await establish('s1', 'resume');
    const afterClose = next();
    sendPermission(send, 83, 's1', 't-149', permissionOptions);
    await afterClose;
    expect(seen[3]!.tool).toBeUndefined();
    client.close();
  });
});
