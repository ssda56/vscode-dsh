import { describe, it, expect, vi } from 'vitest';
import { isWebviewMessage, type WebviewToExtMessage } from '../src/shared/messages.js';
import { SessionController } from '../src/extension/session/sessionController.js';

type DraftUpdate = Extract<WebviewToExtMessage, { type: 'draft/update' }>;
type DraftRemoveChip = Extract<WebviewToExtMessage, { type: 'draft/removeChip' }>;

const update = (patch: Partial<DraftUpdate> = {}): DraftUpdate => ({
  type: 'draft/update', draftEpoch: 0, clientId: 'client-a', sequence: 1, editId: 'edit-1', text: 'hello', ...patch,
});
const removeChip = (patch: Partial<DraftRemoveChip> = {}): DraftRemoveChip => ({
  type: 'draft/removeChip', draftEpoch: 0, id: 'chip', ...patch,
});
const chip = (id: string) => ({
  id, relativePath: 'a.ts', startLine: 1, endLine: 2, languageId: 'ts', content: 'x',
});

describe('host-owned state', () => {
  it('rejects injected locations, commands and malformed snapshot indexes', () => {
    const intent = { type: 'context/openLocation', itemId: 'i', index: 0, version: 1 };
    expect(isWebviewMessage(intent)).toBe(true);
    for (const extra of [{ itemId: '' }, { index: -1 }, { version: 0.5 }, { path: 'a.ts' }, { command: 'open' }]) {
      expect(isWebviewMessage({ ...intent, ...extra })).toBe(false);
    }
  });

  it('appends path-only references without accepting stale edits or clipping a draft', () => {
    const controller = new SessionController('en', () => {});
    controller.edit(update({ text: 'Review @' }));
    expect(controller.appendFileReference('../a', 0, 1)).toBe(false);
    expect(controller.appendFileReference('a', 1, 1)).toBe(false);
    expect(controller.appendFileReference('dir/a b.ts', 0, 1)).toBe(true);
    expect(controller.appendFileReference('other', 0, 1)).toBe(false);
    expect(controller.snapshot().state.draft.text).toBe('Review @"dir/a b.ts" ');
    controller.edit(update({ text: 'x'.repeat(65536), sequence: 2 }));
    expect(controller.appendFileReference('a', 0, 3)).toBe(false);
    expect(controller.snapshot().state.draft.text.length).toBe(65536);
  });

  it.each(['context/addSelection', 'context/referenceFile'])('never accepts data from the Webview in %s', type => {
    const intent = { type, draftEpoch: 1, draftRevision: 9 };
    expect(isWebviewMessage(intent)).toBe(true);
    for (const extra of [{ draftEpoch: -1 }, { draftRevision: undefined }, { text: 'injected' }, { path: 'private' }]) {
      expect(isWebviewMessage({ ...intent, ...extra })).toBe(false);
    }
  });

  it('retains attachments and broadcasts authoritative receipts for duplicate or out-of-order edits', () => {
    const publish = vi.fn();
    const controller = new SessionController('en', publish);
    controller.addChip(chip('chip'));
    const edit = update({ sequence: 1, editId: 'one', text: 'test' });
    controller.edit(edit);
    const appliedVersion = controller.snapshot().state.version;
    controller.edit(edit);
    controller.edit(update({ sequence: 0, editId: 'late', text: 'older' }));

    expect(publish).toHaveBeenCalledTimes(4);
    expect(publish.mock.calls[1]?.[0]).toMatchObject({ editId: 'one', state: { draft: { text: 'test' } } });
    expect(publish.mock.calls[2]?.[0]).toMatchObject({ editId: 'one', state: { version: appliedVersion, draft: { text: 'test' } } });
    expect(publish.mock.calls[3]?.[0]).toMatchObject({ editId: 'late', state: { version: appliedVersion, draft: { text: 'test' } } });
    expect(controller.snapshot().state.draft).toMatchObject({ text: 'test', chips: [{ id: 'chip' }] });
  });

  it('uses per-client monotonic sequence and host arrival last-writer-wins without global baseVersion', () => {
    const publish = vi.fn();
    const controller = new SessionController('en', publish);
    controller.edit(update({ clientId: 'a', sequence: 10, editId: 'a10', text: 'a10' }));
    const afterA10 = controller.snapshot().state.version;
    controller.edit(update({ clientId: 'b', sequence: 1, editId: 'b1', text: 'b1' }));
    expect(controller.snapshot().state.draft.text).toBe('b1');
    controller.edit(update({ clientId: 'a', sequence: 11, editId: 'a11', text: 'a11' }));
    expect(controller.snapshot().state.draft.text).toBe('a11');
    expect(controller.snapshot().state.version).toBe(afterA10 + 2);

    controller.edit(update({ clientId: 'a', sequence: 9, editId: 'a9-late', text: 'must not win' }));
    expect(controller.snapshot().state.draft.text).toBe('a11');
    expect(controller.snapshot().state.version).toBe(afterA10 + 2);
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ editId: 'a9-late', state: { draft: { text: 'a11' } } });
  });

  it('advances draftEpoch on reset, clears per-view sequences and rejects in-flight pre-reset messages with receipts', () => {
    const publish = vi.fn();
    const controller = new SessionController('en', publish);
    controller.addChip(chip('before'));
    controller.edit(update({ clientId: 'a', sequence: 8, editId: 'pre', text: 'before reset' }));
    const epochBefore = controller.snapshot().state.draftEpoch;
    const envBefore = controller.snapshot().state.envRevision;

    controller.reset({ state: 'restricted', reason: 'trust' });
    expect(controller.snapshot().state.draftEpoch).toBe(epochBefore + 1);
    expect(controller.snapshot().state.envRevision).toBe(envBefore + 1);
    expect(controller.snapshot().state.draft).toEqual({ text: '', chips: [], draftRevision: expect.any(Number) });

    controller.addChip(chip('after'));
    const stableVersion = controller.snapshot().state.version;
    const nextEpoch = controller.snapshot().state.draftEpoch;
    controller.edit(update({ draftEpoch: epochBefore, clientId: 'a', sequence: 9, editId: 'inflight', text: 'resurrect' }));
    expect(controller.snapshot().state.draft.text).toBe('');
    expect(controller.snapshot().state.version).toBe(stableVersion);
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({ editId: 'inflight', state: { draftEpoch: nextEpoch, draft: { text: '' } } });

    controller.edit(removeChip({ draftEpoch: epochBefore, id: 'after' }));
    expect(controller.snapshot().state.draft.chips.map(c => c.id)).toEqual(['after']);

    // Reset cleared per-view ordering, so the same client may restart its sequence.
    controller.edit(update({ draftEpoch: nextEpoch, clientId: 'a', sequence: 0, editId: 'post-0', text: 'zero' }));
    controller.edit(update({ draftEpoch: nextEpoch, clientId: 'a', sequence: 1, editId: 'post-1', text: 'fresh' }));
    expect(controller.snapshot().state.draft.text).toBe('fresh');
    controller.edit(removeChip({ draftEpoch: nextEpoch, id: 'after' }));
    expect(controller.snapshot().state.draft.chips).toEqual([]);
  });

  it('keeps envRevision independent of draft keystrokes, locale and chips', () => {
    const controller = new SessionController('en', () => {});
    expect(controller.snapshot().state).toMatchObject({ version: 0, envRevision: 0, draftEpoch: 0 });
    controller.edit(update({ text: 'typing' }));
    controller.setLocale('zh-CN');
    controller.addChip(chip('chip'));
    controller.edit(removeChip());
    expect(controller.snapshot().state).toMatchObject({ envRevision: 0, draftEpoch: 0, draft: { text: 'typing' } });

    controller.setEnvironment({ state: 'dsh_missing' });
    expect(controller.snapshot().state.envRevision).toBe(1);
    expect(controller.snapshot().state.draft.text).toBe('typing');
  });

  it('adds and replaces chips on a non-empty draft without changing draft text', () => {
    const controller = new SessionController('en', () => {});
    const nonEmptyText = '  Investigate terminal failure:\n  pnpm test failed';
    controller.edit(update({ text: nonEmptyText }));
    const before = controller.snapshot().state;

    controller.addChip(chip('sel-1'));
    const afterAdd = controller.snapshot().state;
    expect(afterAdd.draft.text).toBe(nonEmptyText);
    expect(afterAdd.draft.chips.map(c => c.id)).toEqual(['sel-1']);
    expect(afterAdd.draft.draftRevision).toBe(before.draft.draftRevision + 1);
    expect(afterAdd.draftEpoch).toBe(before.draftEpoch);

    // Replacing an existing chip in place must also preserve non-empty text.
    controller.addChip({ ...chip('sel-1'), content: 'updated selection content' });
    const afterReplace = controller.snapshot().state;
    expect(afterReplace.draft.text).toBe(nonEmptyText);
    expect(afterReplace.draft.chips).toHaveLength(1);
    expect(afterReplace.draft.chips[0]!.content).toBe('updated selection content');
    expect(afterReplace.draft.draftRevision).toBe(afterAdd.draft.draftRevision + 1);
  });

  it('rejects invalid identifiers, counters, legacy fields and unimplemented intents at the host boundary', () => {
    expect(isWebviewMessage({ type: 'env/recheck', envRevision: 2 })).toBe(true);
    expect(isWebviewMessage({ type: 'env/installDsh', envRevision: 0 })).toBe(true);
    expect(isWebviewMessage(update({ draftEpoch: 0, sequence: 0, clientId: 'c', editId: 'e' }))).toBe(true);
    expect(isWebviewMessage(update({ clientId: 'x'.repeat(64), editId: 'y'.repeat(64) }))).toBe(true);
    expect(isWebviewMessage(removeChip())).toBe(true);
    expect(isWebviewMessage({ type: 'session/create', operationId: 'op-1' })).toBe(true);
    expect(isWebviewMessage({ type: 'session/new', operationId: 'op-2' })).toBe(true);
    expect(isWebviewMessage({ type: 'session/resume', operationId: 'r1' })).toBe(true);
    expect(isWebviewMessage({ type: 'session/resume', operationId: 'r1', sessionId: 's-1' })).toBe(true);
    const selection = { type: 'session/setConfig', operationId: 'c1', configId: 'model', value: 'high' };
    expect(isWebviewMessage(selection)).toBe(false);
    expect(isWebviewMessage({ ...selection, sessionId: 's', configRevision: 1 })).toBe(true);
    expect(isWebviewMessage({ ...selection, sessionId: 's', configRevision: -1 })).toBe(false);
    expect(isWebviewMessage({ ...selection, sessionId: 's', configRevision: 1, path: 'other' })).toBe(false);
    expect(isWebviewMessage({ type: 'env/refreshModels', envRevision: 0 })).toBe(true);
    expect(isWebviewMessage({ type: 'env/refreshModels', envRevision: 0, command: 'other' })).toBe(false);
    expect(isWebviewMessage({ type: 'session/prompt', operationId: 'p1', draftEpoch: 0 })).toBe(true);
    expect(isWebviewMessage({ type: 'session/cancel', turnId: 't1' })).toBe(true);
    expect(isWebviewMessage({ type: 'session/cancel', turnId: 't1', operationId: 'op-c' })).toBe(true);

    const invalid = [
      null, {}, { type: 'env/installDsh' }, { type: 'env/recheck', version: 2 },
      { type: 'env/recheck', envRevision: -1 }, { type: 'env/recheck', envRevision: 1.5 },
      { type: 'env/recheck', envRevision: NaN }, { type: 'env/recheck', envRevision: Infinity },
      { type: 'env/recheck', envRevision: Number.MAX_SAFE_INTEGER + 1 },
      update({ editId: '' }), update({ editId: 'e'.repeat(65) }),
      update({ clientId: '' }), update({ clientId: 'c'.repeat(65) }),
      update({ sequence: -1 }), update({ sequence: 1.5 }), update({ draftEpoch: -1 }), update({ draftEpoch: 0.5 }),
      update({ text: 'x'.repeat(65537) }), removeChip({ id: '' }), removeChip({ id: 'i'.repeat(65) }),
      removeChip({ draftEpoch: -2 }), { type: 'draft/update', text: 'legacy', editId: 'old' },
      { type: 'draft/removeChip', id: 'chip' }, { type: 'session/prompt' },
      { type: 'session/prompt', operationId: 'p1', draftEpoch: 0, text: 'forged' },
      { type: 'session/prompt', operationId: '', draftEpoch: 0 },
      { type: 'session/prompt', operationId: 'p1', draftEpoch: -1 },
      { type: 'session/create' }, { type: 'session/resume', operationId: '' },
      { type: 'session/resume', operationId: 'r1', sessionId: '' },
      { type: 'session/setConfig', operationId: 'c1', configId: '' },
      { type: 'session/setConfig', operationId: 'c1', configId: 'model' },
      { type: 'session/cancel', turnId: '' }, { type: 'session/cancel' },
      { type: 'checkpoint/revertFile', relativePath: '../file' }, { type: 'draft/update', text: [] },
      { type: 'approval/decide', decision: 'allow_session' },
    ];
    for (const msg of invalid) expect(isWebviewMessage(msg)).toBe(false);
  });
});

describe('checkpoint discovery result', () => {
  it('reports an applied no-op when no checkpoint driver is configured (P1/P2 mode)', async () => {
    const controller = new SessionController('en', () => {});
    await expect(controller.discoverCheckpointReviews('D:/workspace')).resolves.toEqual({
      applied: true, superseded: false,
    });
    const state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    controller.dispose();
  });
});
