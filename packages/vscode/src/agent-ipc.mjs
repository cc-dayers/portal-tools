// @ts-check

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConnection, createServer } from 'node:net';

const MAX_LINE_CHARS = 1_048_576;
const MAX_CONNECTIONS = 16;
const REQUEST_TIMEOUT_MS = 130_000;

/**
 * @param {Record<string, (params?: unknown) => unknown | Promise<unknown>>} api
 */
export async function createAgentIpcServer(api) {
    const id = randomUUID();
    const endpoint = process.platform === 'win32'
        ? `\\\\.\\pipe\\cc-portals-agent-${id}`
        : path.join(os.tmpdir(), `ccpa-${id}.sock`);
    const token = randomBytes(32).toString('hex');
    const methods = new Set([
        'getState', 'getChoices', 'getPresets', 'getLogs', 'launch', 'target',
        'restartAll', 'stop', 'addBackend', 'savePreset', 'renamePreset', 'deletePreset', 'waitFor',
    ]);
    const sockets = new Set();
    const server = createServer((socket) => {
        if (sockets.size >= MAX_CONNECTIONS) {
            socket.destroy();
            return;
        }
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.setEncoding('utf8');
        let buffer = '';
        socket.on('data', (chunk) => {
            buffer += chunk;
            if (buffer.length > MAX_LINE_CHARS && !buffer.includes('\n')) {
                socket.destroy(new Error('Agent request exceeds the maximum size.'));
                return;
            }
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                if (line.length > MAX_LINE_CHARS) {
                    socket.destroy(new Error('Agent request exceeds the maximum size.'));
                    return;
                }
                if (line) void handleRequest(socket, line);
            }
        });
    });

    /** @param {import('node:net').Socket} socket @param {string} line */
    async function handleRequest(socket, line) {
        let request;
        try {
            request = JSON.parse(line);
        } catch {
            writeResponse(socket, null, failure('INVALID_REQUEST', 'Request must be valid JSON.'));
            return;
        }
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            writeResponse(socket, null, failure('INVALID_REQUEST', 'Request must be an object.'));
            return;
        }
        const requestId = ['string', 'number'].includes(typeof request.id) ? request.id : null;
        if (!sameToken(request.token, token)) {
            writeResponse(socket, requestId, failure('UNAUTHORIZED', 'Agent bridge authentication failed.'));
            return;
        }
        if (typeof request.method !== 'string' || !methods.has(request.method)) {
            writeResponse(socket, requestId, failure('METHOD_NOT_FOUND', 'Unsupported agent API method.'));
            return;
        }
        try {
            const result = await api[request.method](request.params);
            writeResponse(socket, requestId, result);
        } catch (error) {
            const details = errorDetails(error);
            writeResponse(socket, requestId, failure(details.code, details.message));
        }
    }

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(endpoint, () => resolve(undefined));
    });
    if (process.platform !== 'win32') await fs.chmod(endpoint, 0o600);

    return {
        endpoint,
        token,
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise((resolve, reject) => {
                server.close((error) => error ? reject(error) : resolve(undefined));
            });
            if (process.platform !== 'win32') await fs.rm(endpoint, { force: true });
        },
    };
}

/**
 * @param {{ endpoint: string, token: string, method: string, params?: unknown, timeoutMs?: number }} options
 * @returns {Promise<unknown>}
 */
export function callAgentIpc({ endpoint, token, method, params, timeoutMs = REQUEST_TIMEOUT_MS }) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
        const socket = createConnection(endpoint);
        socket.setEncoding('utf8');
        let buffer = '';
        let settled = false;
        const timer = setTimeout(() => finish(new Error('Timed out waiting for the Portal Launcher extension.')), timeoutMs);

        /** @param {Error | null} error @param {unknown} [result] */
        function finish(error, result) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (error) reject(error);
            else resolve(result);
        }

        socket.once('connect', () => {
            socket.write(`${JSON.stringify({ id, token, method, params })}\n`);
        });
        socket.on('data', (chunk) => {
            buffer += chunk;
            if (buffer.length > MAX_LINE_CHARS && !buffer.includes('\n')) {
                finish(new Error('Portal Launcher returned an oversized response.'));
                return;
            }
            const newline = buffer.indexOf('\n');
            if (newline < 0) return;
            if (newline > MAX_LINE_CHARS) {
                finish(new Error('Portal Launcher returned an oversized response.'));
                return;
            }
            let response;
            try {
                response = JSON.parse(buffer.slice(0, newline));
            } catch {
                finish(new Error('Portal Launcher returned invalid JSON.'));
                return;
            }
            if (response?.id !== id) {
                finish(new Error('Portal Launcher returned a mismatched response.'));
                return;
            }
            finish(null, response.result);
        });
        socket.once('error', (error) => finish(error));
        socket.once('close', () => {
            if (!settled) finish(new Error('Portal Launcher connection closed before responding.'));
        });
    });
}

/** @param {unknown} candidate @param {string} token */
function sameToken(candidate, token) {
    if (typeof candidate !== 'string') return false;
    const supplied = Buffer.from(candidate);
    const expected = Buffer.from(token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** @param {import('node:net').Socket} socket @param {string | number | null} id @param {unknown} result */
function writeResponse(socket, id, result) {
    if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify({ id, result })}\n`);
}

/** @param {string} code @param {string} message */
function failure(code, message) {
    return { ok: false, error: { code, message, retryable: false }, revision: 0 };
}

/** @param {unknown} error */
function errorDetails(error) {
    const record = typeof error === 'object' && error !== null ? /** @type {Record<string, unknown>} */ (error) : {};
    return {
        code: typeof record.code === 'string' ? record.code : 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
    };
}
