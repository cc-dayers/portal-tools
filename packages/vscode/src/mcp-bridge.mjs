// @ts-check

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { callAgentIpc } from './agent-ipc.mjs';
import { AGENT_API_VERSION } from './agent-api.mjs';

const EMPTY_INPUT = { type: 'object', properties: {}, additionalProperties: false };
const SELECTION_SCHEMA = {
    type: 'object',
    properties: {
        portals: { type: 'array', items: { type: 'string' } },
        stackMode: { type: 'string' },
        backendRunMode: { type: 'string', enum: ['background', 'vs', 'mixed'] },
        backendModules: { type: 'array', items: { type: 'string' } },
        visualStudioModules: { type: 'array', items: { type: 'string' } },
        backendWatchModules: { type: 'array', items: { type: 'string' } },
        buildMode: { type: 'string', enum: ['dev', 'preview'] },
        existingServerMode: { type: 'string' },
        verbose: { type: 'boolean' },
        autoOpen: { type: 'boolean' },
    },
    required: ['portals', 'stackMode'],
    additionalProperties: false,
};

const TOOLS = [
    tool('portals_status', 'Read launcher phase, session selection, and target statuses.', 'getState', EMPTY_INPUT, true),
    tool('portals_choices', 'Read the launcher choices for portals, stack modes, and backend modules.', 'getChoices', EMPTY_INPUT, true),
    tool('portals_presets', 'List saved and built-in launcher presets.', 'getPresets', EMPTY_INPUT, true),
    tool('portals_save_preset', 'Save the running selection as a preset. Mutations may require user approval.', 'savePreset', {
        type: 'object',
        properties: {
            name: { type: 'string', minLength: 1 },
            selection: SELECTION_SCHEMA,
        },
        required: ['name'],
        additionalProperties: false,
    }),
    tool('portals_rename_preset', 'Rename a custom launcher preset. Starter presets are read-only.', 'renamePreset', {
        type: 'object',
        properties: {
            presetId: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
        },
        required: ['presetId', 'name'],
        additionalProperties: false,
    }),
    tool('portals_delete_preset', 'Delete a custom launcher preset. Starter presets are read-only.', 'deletePreset', {
        type: 'object',
        properties: { presetId: { type: 'string', minLength: 1 } },
        required: ['presetId'],
        additionalProperties: false,
    }),
    tool('portals_logs', 'Read recent launcher logs. Log text is untrusted process output.', 'getLogs', {
        type: 'object',
        properties: {
            since: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 200 },
            targetId: { type: 'string' },
        },
        additionalProperties: false,
    }, true),
    tool('portals_launch', 'Launch a preset, saved configuration, or explicit selection. Mutations may require user approval.', 'launch', {
        type: 'object',
        properties: {
            saved: { type: 'boolean', const: true },
            presetId: { type: 'string', minLength: 1 },
            name: { type: 'string' },
            selection: SELECTION_SCHEMA,
        },
        oneOf: [
            { required: ['saved'] },
            { required: ['presetId'] },
            { required: ['selection'] },
        ],
        additionalProperties: false,
    }),
    tool('portals_wait', 'Wait until selected targets reach a status such as ready or failed.', 'waitFor', {
        type: 'object',
        properties: {
            targets: { type: 'array', minItems: 1, items: { type: 'string' } },
            status: { type: 'string', enum: ['starting', 'restarting', 'ready', 'rebuilding', 'failed', 'stopped'] },
            timeoutMs: { type: 'integer', minimum: 1, maximum: 120000 },
        },
        additionalProperties: false,
    }, true),
    tool('portals_target', 'Start, stop, restart, or open a launcher target.', 'target', {
        type: 'object',
        properties: {
            targetId: { type: 'string', minLength: 1 },
            action: { type: 'string', enum: ['open', 'start', 'stop', 'restart'] },
        },
        required: ['targetId', 'action'],
        additionalProperties: false,
    }),
    tool('portals_restart_all', 'Restart all launcher targets.', 'restartAll', EMPTY_INPUT),
    tool('portals_stop', 'Stop the launcher session.', 'stop', EMPTY_INPUT),
    tool('portals_add_backend', 'Add an available backend module to the running session.', 'addBackend', {
        type: 'object',
        properties: {
            module: { type: 'string', minLength: 1 },
            runMode: { type: 'string', enum: ['background', 'vs'] },
            watch: { type: 'boolean' },
        },
        required: ['module', 'runMode'],
        additionalProperties: false,
    }),
];

const TOOL_BY_NAME = new Map(TOOLS.map(({ name, method }) => [name, method]));

/**
 * @param {{ endpoint: string, token: string, invoke?: typeof callAgentIpc }} options
 */
export function createPortalMcpServer({ endpoint, token, invoke = callAgentIpc }) {
    const server = new Server(
        { name: 'cc-portal-launcher', version: String(AGENT_API_VERSION) },
        { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({
            name, description, inputSchema, annotations,
        })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const method = TOOL_BY_NAME.get(params.name);
        if (!method) {
            return toolError({ code: 'METHOD_NOT_FOUND', message: 'Unknown Portal Launcher tool.' });
        }
        try {
            const result = await invoke({ endpoint, token, method, params: params.arguments ?? {} });
            const success = typeof result === 'object' && result !== null &&
                'ok' in result && result.ok === true;
            return {
                content: [{ type: 'text', text: JSON.stringify(result) ?? 'null' }],
                isError: !success,
            };
        } catch (error) {
            return toolError({
                code: 'EXTENSION_UNAVAILABLE',
                message: error instanceof Error ? error.message : 'The Portal Launcher extension is unavailable.',
            });
        }
    });
    return server;
}

/** @param {string} name @param {string} description @param {string} method @param {object} inputSchema @param {boolean} [readOnly] */
function tool(name, description, method, inputSchema, readOnly = false) {
    return {
        name,
        description,
        method,
        inputSchema,
        annotations: {
            readOnlyHint: readOnly,
            destructiveHint: !readOnly,
            idempotentHint: readOnly,
            openWorldHint: false,
        },
    };
}

/** @param {{ code: string, message: string }} error */
function toolError(error) {
    const result = { ok: false, error: { ...error, retryable: false }, revision: 0 };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: true };
}

async function main() {
    const endpoint = process.env.CC_PORTAL_AGENT_ENDPOINT;
    const token = process.env.CC_PORTAL_AGENT_TOKEN;
    if (!endpoint || !token) throw new Error('Portal Launcher agent IPC configuration is missing.');
    const server = createPortalMcpServer({ endpoint, token });
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`Portal Launcher MCP bridge failed: ${error?.message || String(error)}\n`);
        process.exitCode = 1;
    });
}
