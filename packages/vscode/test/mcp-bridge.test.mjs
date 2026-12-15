import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { createAgentApi } from '../src/agent-api.mjs';
import { createAgentIpcServer } from '../src/agent-ipc.mjs';

// Independent v1 examples: do not derive these from the bridge's dispatch table.
const contracts = [
    { name: 'portals_status', method: 'getState', readOnly: true },
    { name: 'portals_choices', method: 'getChoices', readOnly: true },
    { name: 'portals_presets', method: 'getPresets', readOnly: true },
    { name: 'portals_logs', method: 'getLogs', readOnly: true, args: { since: 4, limit: 20, targetId: 'sso' } },
    { name: 'portals_wait', method: 'waitFor', readOnly: true, args: { targets: ['sso'], status: 'ready', timeoutMs: 1000 } },
    { name: 'portals_launch', method: 'launch', args: { presetId: 'daily' } },
    { name: 'portals_target', method: 'target', args: { targetId: 'sso', action: 'restart' } },
    { name: 'portals_restart_all', method: 'restartAll' },
    { name: 'portals_stop', method: 'stop' },
    { name: 'portals_add_backend', method: 'addBackend', args: { module: 'api', runMode: 'background', watch: true } },
    { name: 'portals_save_preset', method: 'savePreset', args: { name: 'Daily' } },
    { name: 'portals_rename_preset', method: 'renamePreset', args: { presetId: 'daily', name: 'Weekday' } },
    { name: 'portals_delete_preset', method: 'deletePreset', args: { presetId: 'weekday' } },
];

describe('agent v1 over MCP stdio and local IPC', () => {
    const client = new Client({ name: 'portal-launcher-test', version: '1.0.0' });
    const schemas = new AjvJsonSchemaValidator();
    const approve = vi.fn().mockResolvedValue(true);
    const handlers = Object.fromEntries(contracts.map(({ method }) => [
        method, vi.fn((params) => ({ method, params: params ?? null })),
    ]));
    const api = createAgentApi({ ...handlers, getRevision: () => 7, getControlPolicy: () => 'ask', approve });
    let ipc;
    let tools;

    beforeAll(async () => {
        ipc = await createAgentIpcServer(api);
        await client.connect(new StdioClientTransport({
            command: process.execPath,
            args: [fileURLToPath(new URL('../src/mcp-bridge.mjs', import.meta.url))],
            env: { CC_PORTAL_AGENT_ENDPOINT: ipc.endpoint, CC_PORTAL_AGENT_TOKEN: ipc.token },
        }));
        ({ tools } = await client.listTools());
    });

    afterAll(async () => {
        await client.close();
        await ipc?.close();
    });

    test('every v1 method has exactly one advertised tool', () => {
        expect(client.getServerVersion().version).toBe('1');
        expect(tools.map(({ name }) => name).sort()).toEqual(contracts.map(({ name }) => name).sort());
        expect(Object.keys(api).sort()).toEqual(['version', ...Object.keys(handlers)].sort());
    });

    test.each(contracts)('$name forwards its v1 arguments and respects the approval policy', async ({
        name, method, args, readOnly = false,
    }) => {
        const { inputSchema, annotations } = tools.find((tool) => tool.name === name);
        expect(annotations).toMatchObject({ readOnlyHint: readOnly, destructiveHint: !readOnly });
        const validate = schemas.getValidator(inputSchema);
        expect(validate(args ?? {})).toMatchObject({ valid: true });
        expect(validate({ ...args, unexpected: true }).valid).toBe(false);

        approve.mockClear();
        const result = await client.callTool({ name, arguments: args ?? {} });
        expect(JSON.parse(result.content[0].text)).toEqual({
            ok: true, data: { method, params: args ?? null }, revision: 7,
        });
        expect(result.isError).toBe(false);
        if (readOnly) expect(approve).not.toHaveBeenCalled();
        else expect(approve).toHaveBeenCalledExactlyOnceWith(method, args);
    });

    test('launch schema requires exactly one source and validates nested selections', () => {
        const validate = schemas.getValidator(tools.find((tool) => tool.name === 'portals_launch').inputSchema);
        const selection = { portals: ['sso'], stackMode: 'frontend-dev-api' };
        expect(validate({ saved: true }).valid).toBe(true);
        expect(validate({ selection }).valid).toBe(true);
        for (const invalid of [{}, { saved: false }, { saved: true, selection }, { selection: { ...selection, extra: 1 } }]) {
            expect(validate(invalid).valid).toBe(false);
        }
    });

    test('denial prevents dispatch and a subsequent host failure retains its retry hint', async () => {
        const request = { name: 'portals_launch', arguments: { saved: true } };
        handlers.launch.mockClear();
        approve.mockResolvedValueOnce(false);
        const denied = await client.callTool(request);
        expect(denied.isError).toBe(true);
        expect(JSON.parse(denied.content[0].text)).toEqual({
            ok: false, error: { code: 'NEEDS_APPROVAL', message: expect.any(String), retryable: false }, revision: 7,
        });
        expect(handlers.launch).not.toHaveBeenCalled();

        handlers.launch.mockRejectedValueOnce(Object.assign(new Error('Host busy'), { code: 'HOST_BUSY', retryable: true }));
        const failed = await client.callTool(request);
        expect(failed.isError).toBe(true);
        expect(JSON.parse(failed.content[0].text)).toEqual({
            ok: false, error: { code: 'HOST_BUSY', message: 'Host busy', retryable: true }, revision: 7,
        });
    });
});
