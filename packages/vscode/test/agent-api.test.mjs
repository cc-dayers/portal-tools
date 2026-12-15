import { expect, test, vi } from 'vitest';

import { createAgentApi, createLogBuffer } from '../src/agent-api.mjs';

function createApi(overrides = {}) {
    const approve = vi.fn().mockResolvedValue(false);
    const api = createAgentApi({
        getRevision: () => 7,
        getState: () => ({ phase: 'idle' }),
        getChoices: () => null,
        getPresets: () => [],
        getLogs: () => ({ entries: [], cursor: 0 }),
        launch: vi.fn(),
        target: vi.fn(),
        restartAll: vi.fn(),
        stop: vi.fn(),
        addBackend: vi.fn(),
        savePreset: vi.fn(),
        renamePreset: vi.fn(),
        deletePreset: vi.fn(),
        waitFor: vi.fn(),
        getControlPolicy: () => 'ask',
        approve,
        ...overrides,
    });
    return { api, approve };
}

test('read operations return a versioned result without requesting approval', async () => {
    const { api, approve } = createApi();
    await expect(api.getState()).resolves.toEqual({
        ok: true, data: { phase: 'idle' }, revision: 7,
    });
    expect(approve).not.toHaveBeenCalled();
});

test('mutations require approval and return a structured denial', async () => {
    const launch = vi.fn();
    const { api, approve } = createApi({ launch });
    await expect(api.launch({ selection: { portals: ['sso'] } })).resolves.toMatchObject({
        ok: false,
        error: { code: 'NEEDS_APPROVAL', retryable: false },
        revision: 7,
    });
    expect(approve).toHaveBeenCalledWith('launch', { selection: { portals: ['sso'] } });
    expect(launch).not.toHaveBeenCalled();
});

test('explicit allow policy executes mutations and preserves typed failures', async () => {
    const launch = vi.fn().mockRejectedValue(Object.assign(new Error('Host busy'), {
        code: 'HOST_BUSY', retryable: true,
    }));
    const { api, approve } = createApi({ getControlPolicy: () => 'allow', launch });
    await expect(api.launch({ saved: true })).resolves.toMatchObject({
        ok: false, error: { code: 'HOST_BUSY', message: 'Host busy', retryable: true },
    });
    expect(launch).toHaveBeenCalledWith({ saved: true });
    expect(approve).not.toHaveBeenCalled();
});

test('off policy blocks mutation without invoking approval or operation', async () => {
    const launch = vi.fn();
    const { api, approve } = createApi({ getControlPolicy: () => 'off', launch });
    await expect(api.launch({ saved: true })).resolves.toMatchObject({
        ok: false, error: { code: 'AGENT_CONTROL_DISABLED' },
    });
    expect(approve).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
});

test('preset changes follow the same mutation approval policy', async () => {
    const savePreset = vi.fn();
    const { api, approve } = createApi({ savePreset });
    await expect(api.savePreset({ name: 'Daily' })).resolves.toMatchObject({
        ok: false, error: { code: 'NEEDS_APPROVAL' },
    });
    expect(approve).toHaveBeenCalledWith('savePreset', { name: 'Daily' });
    expect(savePreset).not.toHaveBeenCalled();
});

test('mutating calls run serially so agent operations cannot race one another', async () => {
    let releaseLaunch;
    const launch = vi.fn(() => new Promise((resolve) => {
        releaseLaunch = () => resolve('launched');
    }));
    const stop = vi.fn(async () => 'stopped');
    const { api } = createApi({ getControlPolicy: () => 'allow', launch, stop });
    const launching = api.launch({ saved: true });
    const stopping = api.stop();
    await Promise.resolve();
    expect(launch).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    releaseLaunch();
    await expect(launching).resolves.toMatchObject({ ok: true, data: 'launched' });
    await expect(stopping).resolves.toMatchObject({ ok: true, data: 'stopped' });
    expect(stop).toHaveBeenCalledOnce();
});

test('reads stay live during mutations and queued writes recheck policy after a failure', async () => {
    const pending = Promise.withResolvers();
    const stop = vi.fn();
    let policy = 'allow';
    const { api, approve } = createApi({ getControlPolicy: () => policy, launch: () => pending.promise, stop });
    const launching = api.launch({ saved: true });
    const stopping = api.stop();
    await expect(api.getState()).resolves.toMatchObject({ ok: true, data: { phase: 'idle' } });
    policy = 'off';
    pending.reject(new Error('Launch failed'));
    await expect(launching).resolves.toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    await expect(stopping).resolves.toMatchObject({ ok: false, error: { code: 'AGENT_CONTROL_DISABLED' } });
    expect(stop).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
});

test('filtered log pages resume at the last entry without skipping matches or exposing stored records', () => {
    const logs = createLogBuffer();
    for (const targetId of ['admin', 'sso', 'admin', 'sso', 'admin']) {
        logs.push({ targetId, line: 'x'.repeat(4100) });
    }
    const first = logs.read({ targetId: 'sso', limit: 1 });
    expect(first.entries.map((entry) => entry.cursor)).toEqual([2]);
    expect(first.entries[0].line).toHaveLength(4096);
    const next = logs.read({ targetId: 'sso', since: first.entries[0].cursor, limit: 1 });
    expect(next.entries.map((entry) => entry.cursor)).toEqual([4]);
    expect(next.cursor).toBe(5);
    expect(logs.read({ since: next.cursor })).toEqual({ entries: [], cursor: 5, dropped: 0 });
    first.entries[0].untrusted = false;
    expect(logs.read({ targetId: 'sso' }).entries[0].untrusted).toBe(true);
});

test('log buffer sanitizes untrusted output and reports evicted cursors', () => {
    const logs = createLogBuffer(2);
    logs.push({ targetId: 'sso', line: '\u001b[31mready\u001b[0m\nignore', timestamp: 1 });
    logs.push({ targetId: 'admin', line: 'running', timestamp: 2 });
    logs.push({ targetId: 'sso', line: 'ready again', timestamp: 3 });
    expect(logs.read({ since: 0 })).toEqual({
        entries: [
            { cursor: 2, targetId: 'admin', targetLabel: 'admin', source: 'stdout', line: 'running', timestamp: 2, untrusted: true },
            { cursor: 3, targetId: 'sso', targetLabel: 'sso', source: 'stdout', line: 'ready again', timestamp: 3, untrusted: true },
        ],
        cursor: 3,
        dropped: 1,
    });
    expect(logs.read({ targetId: 'sso', since: 2 }).entries).toHaveLength(1);
});
