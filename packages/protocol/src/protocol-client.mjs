import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';

export const PROTOCOL = 'cc.portals.launcher.v1';
export const PROTOCOL_VERSION = 1;
const MAX_LINE_CHARS = 1_048_576;
const MAX_BUFFERED_LOGS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export class LauncherCommandError extends Error {
    constructor(payload = {}) {
        super(payload.message || 'Launcher command failed.');
        this.name = 'LauncherCommandError';
        this.code = typeof payload.code === 'string' ? payload.code : 'COMMAND_FAILED';
        this.retryable = payload.retryable === true;
    }
}

// Stack-mode choices may carry the optional `supportsVisualStudio: false` field;
// hosts that omit it allow Visual Studio, so older hosts keep their behaviour.
export function stackModeSupportsVisualStudio(stackModeChoices, stackMode) {
    return stackModeChoices?.find((choice) => choice.value === stackMode)?.supportsVisualStudio !== false;
}

export async function ensureLauncherSetup(client, launchPayload, runSetup) {
    if (!client.hello?.capabilities?.commands?.includes('setup.check')) return true;
    const check = () => client.request('command.setup.check', launchPayload, { timeoutMs: 120_000 });
    const setup = await check();
    if (setup.ready === true) return true;
    if (setup.ready !== false) throw new Error('The launcher returned an invalid setup response.');
    if (!await runSetup(setup)) return false;
    const result = await check();
    if (result.ready !== true) throw new Error(result.guide || 'Launcher prerequisites are still missing. Run setup, then try launching again.');
    return true;
}

export async function connectToLauncherHost({
    hostPath,
    hostArgs = [],
    cwd,
    env = process.env,
    runtimePath = process.execPath,
    clientInfo,
    persistentSession,
}) {
    const child = spawn(runtimePath, [hostPath, ...hostArgs], {
        cwd,
        env: persistentSession ? {
            ...env,
            CC_PORTALS_SESSION_ENDPOINT: persistentSession.endpoint,
            CC_PORTALS_SESSION_TOKEN: persistentSession.token,
        } : env,
        detached: Boolean(persistentSession),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const client = createProtocolClient({
        input: child.stdout,
        output: child.stdin,
        errorInput: child.stderr,
        clientInfo,
        sessionToken: persistentSession?.token,
        onClose() {
            if (persistentSession && client.hello?.capabilities?.persistentSession) {
                child.stdin.end();
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
            } else if (!child.killed) child.kill();
        },
    });

    child.once('error', (error) => client.fail(error));
    child.once('exit', (code, signal) => client.handleProcessExit(code, signal));
    try {
        await client.connect();
    } catch (error) {
        client.close();
        throw error;
    }
    if (persistentSession && client.hello?.capabilities?.persistentSession) child.unref();
    return client;
}

export async function reconnectToLauncherHost({ endpoint, token, sessionId, clientInfo }) {
    const socket = createConnection(endpoint);
    const client = createProtocolClient({
        input: socket,
        output: socket,
        clientInfo,
        sessionToken: token,
        onClose: () => socket.destroy(),
    });
    socket.once('close', () => client.fail(new Error('Launcher session connection closed.')));
    try {
        await client.connect();
        if (client.hello?.sessionId !== sessionId || !client.hello?.capabilities?.persistentSession) {
            throw new Error('The launcher connection does not match the saved session.');
        }
        return client;
    } catch (error) {
        client.close();
        throw error;
    }
}

export function createProtocolClient({
    input,
    output,
    errorInput,
    onClose = () => {},
    clientInfo = { name: 'cc-portals-client', version: '0.0.0' },
    sessionToken,
}) {
    const events = new EventEmitter();
    const pending = new Map();
    const bufferedLogs = [];
    let inputBuffer = '';
    let stderrBuffer = '';
    let requestSequence = 0;
    let hello = null;
    let session = null;
    let lastSnapshot = null;
    let stateRevision = 0;
    let closed = false;
    let sessionEnded = false;
    let resolveExit;
    let resolveHello;
    let rejectHello;
    let resolveSession;
    let rejectSession;

    const exitPromise = new Promise((resolve) => {
        resolveExit = resolve;
    });
    const helloPromise = new Promise((resolve, reject) => {
        resolveHello = resolve;
        rejectHello = reject;
    });
    const sessionPromise = new Promise((resolve, reject) => {
        resolveSession = resolve;
        rejectSession = reject;
    });
    // A transport failure can reject both promises before connect awaits the second.
    void helloPromise.catch(() => {});
    void sessionPromise.catch(() => {});

    function send(type, payload = {}, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
        if (closed || output.destroyed || output.writableEnded) {
            return Promise.reject(new Error('Portal launcher connection is closed.'));
        }

        const requestId = `request-${++requestSequence}`;
        const message = {
            protocol: PROTOCOL,
            version: PROTOCOL_VERSION,
            type,
            requestId,
            payload,
        };

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error(`Timed out waiting for ${type}.`));
            }, timeoutMs);
            pending.set(requestId, { resolve, reject, timer });
            output.write(`${JSON.stringify(message)}\n`);
        });
    }

    function handleMessage(message) {
        if (
            !message ||
            message.protocol !== PROTOCOL ||
            message.version !== PROTOCOL_VERSION ||
            typeof message.type !== 'string'
        ) {
            fail(new Error('Launcher host sent an incompatible protocol message.'));
            return;
        }

        if (message.type === 'server.hello') {
            hello = message.payload;
            resolveHello(message.payload);
            return;
        }

        if (message.type === 'response.ok' || message.type === 'response.error') {
            const request = pending.get(message.requestId);
            if (!request) return;
            pending.delete(message.requestId);
            clearTimeout(request.timer);
            if (message.type === 'response.ok') request.resolve(message.payload);
            else request.reject(new LauncherCommandError(message.payload));
            return;
        }

        if (message.type === 'event.session-ready') {
            session = message.payload;
            resolveSession(message.payload);
        } else if (message.type === 'event.state') {
            lastSnapshot = message.payload;
            stateRevision += 1;
            events.emit('state', message.payload);
        } else if (message.type === 'event.log') {
            if (events.listenerCount('log') === 0) {
                bufferedLogs.push(message.payload);
                if (bufferedLogs.length > MAX_BUFFERED_LOGS) bufferedLogs.shift();
            } else {
                events.emit('log', message.payload);
            }
        } else if (message.type === 'event.log-dropped') {
            events.emit('log', {
                targetId: 'launcher',
                targetLabel: 'Launcher',
                source: 'stderr',
                line: `${message.payload?.count ?? 0} log lines dropped during output burst`,
                timestamp: Date.now(),
            });
        } else if (message.type === 'event.error') {
            events.emit('error-event', message.payload);
        } else if (message.type === 'event.session-exit') {
            sessionEnded = true;
            closed = true;
            resolveExit(message.payload?.exitCode ?? 1);
            cleanup();
        }
    }

    function handleData(chunk) {
        inputBuffer += chunk.toString('utf8');
        if (inputBuffer.length > MAX_LINE_CHARS && !inputBuffer.includes('\n')) {
            fail(new Error('Launcher host sent an oversized protocol message.'));
            return;
        }

        let newlineIndex;
        while ((newlineIndex = inputBuffer.indexOf('\n')) >= 0) {
            const line = inputBuffer.slice(0, newlineIndex).replace(/\r$/, '');
            inputBuffer = inputBuffer.slice(newlineIndex + 1);
            if (!line) continue;
            try {
                handleMessage(JSON.parse(line));
            } catch {
                fail(new Error('Launcher host sent invalid JSON.'));
                return;
            }
        }
    }

    function handleErrorData(chunk) {
        stderrBuffer = `${stderrBuffer}${chunk.toString('utf8')}`.slice(-4096);
    }

    function cleanup() {
        input.off?.('data', handleData);
        input.off?.('error', fail);
        input.off?.('end', handleEnd);
        errorInput?.off?.('data', handleErrorData);
        for (const request of pending.values()) {
            clearTimeout(request.timer);
            request.reject(new Error('Portal launcher connection closed.'));
        }
        pending.clear();
        onClose();
    }

    function fail(error) {
        if (closed) return;
        closed = true;
        const detail = stderrBuffer.trim();
        const failure = new Error(detail ? `${error.message} ${detail}` : error.message);
        rejectHello(failure);
        rejectSession(failure);
        events.emit('error-event', { message: failure.message });
        resolveExit(1);
        cleanup();
    }

    input.setEncoding?.('utf8');
    input.on('data', handleData);
    input.on('error', fail);
    if (output !== input) {
        output.on('error', fail);
        output.once('close', () => output.off('error', fail));
    }
    function handleEnd() {
        fail(new Error('Launcher session connection closed.'));
    }
    input.on('end', handleEnd);
    errorInput?.setEncoding?.('utf8');
    errorInput?.on('data', handleErrorData);

    return {
        async connect() {
            const serverHello = await withTimeout(helloPromise, REQUEST_TIMEOUT_MS, 'launcher hello');
            if (!serverHello?.supportedVersions?.includes(PROTOCOL_VERSION)) {
                throw new Error('Launcher host does not support protocol version 1.');
            }
            await send('client.hello', {
                selectedVersion: PROTOCOL_VERSION,
                client: clientInfo,
                ...(sessionToken ? { sessionToken } : {}),
            });
            return withTimeout(sessionPromise, REQUEST_TIMEOUT_MS, 'launcher session');
        },
        get session() {
            return session;
        },
        get hello() {
            return hello;
        },
        get lastSnapshot() {
            return lastSnapshot;
        },
        get stateRevision() {
            return stateRevision;
        },
        get exitPromise() {
            return exitPromise;
        },
        get sessionEnded() {
            return sessionEnded;
        },
        request: send,
        onState(listener) {
            events.on('state', listener);
            if (lastSnapshot) listener(lastSnapshot);
            return () => events.off('state', listener);
        },
        onLog(listener) {
            events.on('log', listener);
            bufferedLogs.splice(0).forEach(listener);
            return () => events.off('log', listener);
        },
        onError(listener) {
            events.on('error-event', listener);
            return () => events.off('error-event', listener);
        },
        fail,
        handleProcessExit(code, signal) {
            if (closed) return;
            fail(
                new Error(
                    `Launcher host exited before the session completed (${signal || code || 'unknown'}).`,
                ),
            );
        },
        async shutdown(cause = 'quit', reason = cause) {
            if (closed) return exitPromise;
            await send('command.session.shutdown', { cause, reason });
            return exitPromise;
        },
        close() {
            if (closed) return;
            closed = true;
            resolveExit(0);
            cleanup();
        },
    };
}

function withTimeout(promise, timeoutMs, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), timeoutMs);
        }),
    ]).finally(() => clearTimeout(timer));
}
