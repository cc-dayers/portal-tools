import { expect, test } from 'vitest';

import { callAgentIpc, createAgentIpcServer } from '../src/agent-ipc.mjs';

test('authenticated IPC dispatches only the versioned agent API methods', async () => {
    const api = {
        getState: async () => ({ ok: true, data: { phase: 'idle' }, revision: 1 }),
    };
    const server = await createAgentIpcServer(api);
    try {
        await expect(callAgentIpc({
            endpoint: server.endpoint,
            token: server.token,
            method: 'getState',
        })).resolves.toEqual({ ok: true, data: { phase: 'idle' }, revision: 1 });
        await expect(callAgentIpc({
            endpoint: server.endpoint,
            token: 'wrong-token',
            method: 'getState',
        })).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } });
        await expect(callAgentIpc({
            endpoint: server.endpoint,
            token: server.token,
            method: 'rawProtocol',
        })).resolves.toMatchObject({ ok: false, error: { code: 'METHOD_NOT_FOUND' } });
    } finally {
        await server.close();
    }
});
