import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const mocks = vi.hoisted(() => ({
    commands: new Map(),
    executeCommand: vi.fn(),
    connect: vi.fn(),
    reconnect: vi.fn(),
    createQuickPick: vi.fn(),
    input: vi.fn(),
    information: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    mode: 'full',
    update: vi.fn(),
    onConfiguration: null,
    provider: null,
    pickers: [],
    finish: null,
    executeTask: vi.fn(),
    taskProcessEnd: null,
    taskEnd: null,
    workspaceFolders: [],
    stat: vi.fn(),
    readFile: vi.fn(),
    agentControl: 'ask',
}));

vi.mock('vscode', () => ({
    ConfigurationTarget: { Global: 1 },
    ExtensionMode: { Development: 2, Test: 3 },
    QuickPickItemKind: { Separator: -1 },
    QuickInputButtons: { Back: {} },
    TaskScope: { Workspace: 2 },
    TaskRevealKind: { Always: 1 },
    TaskPanelKind: { Dedicated: 2 },
    Task: class { constructor(definition, scope, name, source, execution) { Object.assign(this, { definition, scope, name, source, execution }); } },
    ProcessExecution: class { constructor(command, args, options) { Object.assign(this, { command, args, options }); } },
    ShellExecution: class { constructor(command, args, options) { Object.assign(this, { command, args, options }); } },
    tasks: {
        executeTask: mocks.executeTask,
        onDidEndTaskProcess: (handler) => { mocks.taskProcessEnd = handler; return { dispose() {} }; },
        onDidEndTask: (handler) => { mocks.taskEnd = handler; return { dispose() {} }; },
    },
    Uri: { joinPath: (base, ...parts) => ({ ...base, fsPath: path.posix.join(base.fsPath, ...parts) }) },
    commands: {
        executeCommand: mocks.executeCommand,
        registerCommand: (name, handler) => {
            mocks.commands.set(name, handler);
            return { dispose() {} };
        },
    },
    workspace: {
        get workspaceFolders() { return mocks.workspaceFolders; },
        fs: { stat: mocks.stat, readFile: mocks.readFile },
        getConfiguration: () => ({
            get: (key, fallback) => key === 'presets.displayMode' ? mocks.mode ?? fallback : mocks.agentControl ?? fallback,
            update: mocks.update,
        }),
        onDidChangeConfiguration: (handler) => {
            mocks.onConfiguration = handler;
            return { dispose() {} };
        },
    },
    window: {
        createOutputChannel: () => ({ info() {}, error() {}, dispose() {} }),
        createQuickPick: mocks.createQuickPick,
        showInputBox: mocks.input,
        showInformationMessage: mocks.information,
        showWarningMessage: mocks.warning,
        showErrorMessage: mocks.error,
        registerWebviewViewProvider: (_id, provider) => {
            mocks.provider = provider;
            return { dispose() {} };
        },
    },
}));

vi.mock('@cc-dayers/portal-protocol', async (importOriginal) => ({
    ...(await importOriginal()),
    connectToLauncherHost: mocks.connect,
    reconnectToLauncherHost: mocks.reconnect,
}));

import { activate, deactivate } from '../src/extension.mjs';

const SELECTION = {
    portals: ['sso'], stackMode: 'frontend-dev-api', buildMode: 'dev',
    existingServerMode: 'reuse', autoOpen: false,
};
const PRESET = { id: 'daily', name: 'Daily', summary: 'Old summary', selection: SELECTION };

describe('preset settings and actions', () => {
    let storage;
    let receive;
    let posted;
    let client;
    let api;
    let context;
    let webview;
    let stateListeners;

    beforeEach(async () => {
        vi.clearAllMocks();
        mocks.commands.clear();
        mocks.pickers = [];
        mocks.finish = null;
        mocks.mode = 'full';
        mocks.agentControl = 'ask';
        mocks.workspaceFolders = [{ uri: { fsPath: '/app' } }];
        mocks.stat.mockResolvedValue({});
        mocks.readFile.mockResolvedValue(Buffer.from(JSON.stringify({ packageManager: 'yarn@4.18.1' })));
        mocks.input.mockResolvedValue('Daily updated');
        mocks.warning.mockResolvedValue('Delete');
        mocks.update.mockImplementation(async (_key, value) => {
            mocks.mode = value;
            mocks.onConfiguration({ affectsConfiguration: (key) => key === 'ccPortalLauncher.presets.displayMode' });
        });
        mocks.createQuickPick.mockImplementation(() => {
            let accept;
            const picker = {
                onDidAccept: (handler) => { accept = handler; },
                onDidHide() {},
                onDidTriggerButton() {},
                dispose() {},
                show() {
                    queueMicrotask(() => {
                        picker.initialSelectedValues = (picker.selectedItems ?? []).map((item) => item.value);
                        if (picker.canSelectMany) {
                            picker.selectedItems = picker.items.filter((item) => item.value === 'coordinator');
                        } else if (picker.title.endsWith('Finish') && mocks.finish) {
                            picker.selectedItems = picker.items.filter((item) => item.value === mocks.finish);
                        } else {
                            picker.selectedItems = picker.activeItems ?? [picker.items.find((item) => item.value !== undefined)];
                        }
                        accept();
                    });
                },
            };
            mocks.pickers.push(picker);
            return picker;
        });
        const exit = Promise.withResolvers();
        stateListeners = new Set();
        client = {
            session: {
                initialSelection: SELECTION,
                choices: {
                    portals: [{ label: 'SSO', value: 'sso' }, { label: 'Coordinator', value: 'coordinator' }],
                    stackModes: [
                        { label: 'Dev API', value: 'frontend-dev-api' },
                        { label: 'Local data', value: 'fullstack-local-db' },
                    ],
                    existingServerModes: [{ label: 'Reuse', value: 'reuse' }],
                },
            },
            exitPromise: exit.promise,
            onState(listener) {
                stateListeners.add(listener);
                if (this.lastSnapshot) listener(this.lastSnapshot);
                return () => stateListeners.delete(listener);
            },
            emitState(...targets) {
                this.lastSnapshot = { targets };
                for (const listener of stateListeners) listener(this.lastSnapshot);
            },
            onLog: () => () => {},
            onError: () => () => {},
            request: vi.fn().mockResolvedValue({}),
            close: vi.fn(() => exit.resolve(0)),
            shutdown: vi.fn(async () => exit.resolve(0)),
        };
        mocks.connect.mockResolvedValue(client);
        storage = new Map([
            ['ccPortalLauncher.presets', [structuredClone(PRESET)]],
            ['ccPortalLauncher.usage', { last: { presetId: 'daily', at: 10 }, used: { daily: 10 } }],
        ]);
        context = {
            subscriptions: [], extensionUri: { fsPath: '/extension' }, extensionMode: 3,
            extension: { packageJSON: { version: '0.1.9' } },
            workspaceState: {
                get: (key, fallback) => storage.get(key) ?? fallback,
                update: async (key, value) => {
                    if (value === undefined) storage.delete(key);
                    else storage.set(key, value);
                },
            },
            secrets: {
                get: vi.fn(async () => 'test-session-token'),
                store: vi.fn().mockResolvedValue(undefined),
                delete: vi.fn().mockResolvedValue(undefined),
            },
        };
        api = await activate(context);
        posted = vi.fn();
        webview = {
            asWebviewUri: (uri) => uri.fsPath,
            cspSource: 'test', postMessage: posted,
            onDidReceiveMessage: (handler) => { receive = handler; },
        };
        mocks.provider.resolveWebviewView({
            visible: true,
            webview,
            onDidChangeVisibility() {},
            onDidDispose() {},
        });
    });

    afterEach(async () => {
        await deactivate();
        for (const subscription of context.subscriptions) subscription.dispose();
    });

    test('registers the update command without contacting the launcher', () => {
        expect(mocks.commands.get('ccPortalLauncher.checkForUpdates')).toBeTypeOf('function');
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    test('exposes a versioned read API and registers agent commands without connecting', async () => {
        expect(api.agentApi.version).toBe(1);
        await expect(api.agentApi.getState()).resolves.toMatchObject({
            ok: true,
            data: { phase: 'idle', connected: false, running: false },
            revision: expect.any(Number),
        });
        await expect(mocks.commands.get('ccPortalLauncher.agent.getChoices')()).resolves.toMatchObject({
            ok: true, data: null,
        });
        const { contributes } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        const prefix = 'ccPortalLauncher.agent.';
        const expected = Object.keys(api.agentApi).filter((key) => key !== 'version').map((key) => prefix + key).sort();
        const agentCommands = (commands) => commands.filter((command) => command.startsWith(prefix)).sort();
        expect(agentCommands([...mocks.commands.keys()])).toEqual(expected);
        expect(agentCommands(contributes.commands.map(({ command }) => command))).toEqual(expected);
        const hidden = contributes.menus.commandPalette.filter(({ when }) => when === 'false');
        expect(agentCommands(hidden.map(({ command }) => command))).toEqual(expected);
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    test.each([
        ['launch', { saved: true, presetId: 'daily' }],
        ['launch', { saved: true, selection: SELECTION }],
        ['target', { targetId: 'sso', action: 'logs' }],
        ['addBackend', { module: 'api', runMode: 'vs', watch: true }],
        ['waitFor', { targets: [] }],
        ['waitFor', { timeoutMs: 120001 }],
        ['getLogs', { since: -1 }],
        ['getLogs', { limit: 201 }],
        ['deletePreset', { presetId: 'daily', extra: true }],
    ])('agent command %s rejects invalid input %j without side effects', async (method, options) => {
        mocks.agentControl = 'allow';
        const result = await mocks.commands.get(`ccPortalLauncher.agent.${method}`)(options);
        expect(result).toEqual({
            ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.any(String), retryable: false },
            revision: expect.any(Number),
        });
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(client.request).not.toHaveBeenCalled();
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(mocks.error).not.toHaveBeenCalled();
    });

    test('agent state reads are detached and revisions track changes, not polls or duplicate events', async () => {
        const agent = api.agentApi;
        const idle = await agent.getState();
        mocks.agentControl = 'allow';
        await agent.launch({ saved: true });
        client.emitState({ id: 'sso', status: 'starting' });
        const starting = await agent.getState();
        expect(starting.revision).toBeGreaterThan(idle.revision);
        starting.data.snapshot.targets[0].status = 'failed';
        starting.data.selection.portals.length = 0;
        starting.data.choices.portals.length = 0;
        const again = await mocks.commands.get('ccPortalLauncher.agent.getState')();
        expect(again.revision).toBe(starting.revision);
        expect(again.data).toMatchObject({
            phase: 'running', running: true, connected: true,
            snapshot: { targets: [{ id: 'sso', status: 'starting' }] },
            selection: { portals: ['sso'] }, choices: { portals: [{ value: 'sso' }, { value: 'coordinator' }] },
        });
        client.emitState({ id: 'sso', status: 'starting' });
        expect((await agent.getState()).revision).toBe(starting.revision);
        client.emitState({ id: 'sso', status: 'ready' });
        expect((await agent.getState()).revision).toBeGreaterThan(starting.revision);
    });

    test('waitFor resolves only the requested targets and unsubscribes on success or failure', async () => {
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        mocks.agentControl = 'off';
        const agent = api.agentApi;
        const count = stateListeners.size;
        const waiting = agent.waitFor({ targets: ['sso'] });
        expect(stateListeners.size).toBe(count + 1);
        client.emitState({ id: 'sso', status: 'starting' }, { id: 'admin', status: 'ready' });
        expect(stateListeners.size).toBe(count + 1);
        const ready = { id: 'sso', status: 'ready' };
        client.emitState(ready, { id: 'admin', status: 'starting' });
        await expect(waiting).resolves.toEqual({
            ok: true, data: { targets: [ready] }, revision: (await agent.getState()).revision,
        });
        expect(stateListeners.size).toBe(count);
        const all = agent.waitFor();
        client.emitState(ready, { id: 'admin', status: 'failed' });
        await expect(all).resolves.toMatchObject({ ok: false, error: { code: 'TARGET_FAILED', retryable: true } });
        await expect(agent.waitFor({ targets: ['unknown'] })).resolves.toMatchObject({
            ok: false, error: { code: 'NOT_FOUND', retryable: false },
        });
        expect(stateListeners.size).toBe(count);
        expect(mocks.warning).not.toHaveBeenCalled();
    });

    test('waitFor expires at its requested deadline and releases its subscription', async () => {
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        const count = stateListeners.size;
        vi.useFakeTimers();
        try {
            const waiting = api.agentApi.waitFor({ timeoutMs: 120000 });
            await vi.advanceTimersByTimeAsync(119999);
            expect(stateListeners.size).toBe(count + 1);
            await vi.advanceTimersByTimeAsync(1);
            await expect(waiting).resolves.toMatchObject({ ok: false, error: { code: 'TIMEOUT', retryable: true } });
            expect(stateListeners.size).toBe(count);
        } finally {
            vi.useRealTimers();
        }
    });

    test('approved target and session commands respect live target state and host payloads', async () => {
        mocks.agentControl = 'allow';
        const agent = api.agentApi;
        await agent.launch({ saved: true });
        client.request.mockClear();
        const restart = { targetId: 'sso', action: 'restart' };
        client.emitState({ id: 'sso', status: 'starting' });
        await expect(agent.target(restart)).resolves.toMatchObject({ ok: false, error: { code: 'TARGET_ACTION_NOT_ALLOWED' } });
        expect(client.request).not.toHaveBeenCalled();
        client.emitState({ id: 'sso', status: 'ready' });
        await expect(agent.target(restart)).resolves.toMatchObject({ ok: true });
        await expect(agent.restartAll()).resolves.toMatchObject({ ok: true });
        await expect(agent.stop()).resolves.toMatchObject({ ok: true });
        expect(client.request.mock.calls).toEqual([
            ['command.target.restart', { targetId: 'sso' }],
            ['command.session.restart-all'],
            ['command.session.shutdown', { cause: 'quit', reason: expect.any(String) }],
        ]);
    });

    test('adding a backend changes selection only on host acceptance and cannot double-add', async () => {
        mocks.agentControl = 'allow';
        client.session.choices.backendModules = [{ value: 'api' }, { value: 'patients' }];
        const agent = api.agentApi;
        await agent.launch({ selection: { ...SELECTION, stackMode: 'fullstack-local-db', backendModules: ['api'] } });
        const request = { module: 'patients', runMode: 'background', watch: true };
        client.request.mockClear().mockRejectedValueOnce(Object.assign(new Error('Busy'), { code: 'BUSY', retryable: true }));
        await expect(agent.addBackend(request)).resolves.toMatchObject({ ok: false, error: { code: 'BUSY', retryable: true } });
        expect((await agent.getState()).data.selection.backendModules).toEqual(['api']);
        await expect(agent.addBackend(request)).resolves.toMatchObject({
            ok: true, data: { selection: { backendModules: ['api', 'patients'], backendWatchModules: ['patients'] } },
        });
        await expect(agent.addBackend(request)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_SELECTION' } });
        expect(client.request.mock.calls).toEqual([['command.backend.add', request], ['command.backend.add', request]]);
    });

    test('an approved agent launch reports missing prerequisites without starting setup or targets', async () => {
        mocks.warning.mockResolvedValueOnce('Allow Once');
        client.hello = { capabilities: { commands: ['setup.check'] } };
        client.request.mockResolvedValueOnce({ ready: false, missing: [{ name: 'Podman' }], guide: 'Install Podman' });
        await expect(api.agentApi.launch({ saved: true })).resolves.toMatchObject({
            ok: false, error: { code: 'SETUP_REQUIRED', message: 'Install Podman', retryable: false },
        });
        expect(client.request.mock.calls.map(([type]) => type)).toEqual(['command.setup.check']);
        expect(mocks.executeTask).not.toHaveBeenCalled();
        expect(mocks.warning).toHaveBeenCalledOnce();
        expect(api.phase).toBe('idle');
    });

    test('agent mutations ask for approval, then launch only a validated selection when allowed', async () => {
        const selection = {
            portals: ['sso'], stackMode: 'frontend-dev-api', existingServerMode: 'reuse',
            buildMode: 'dev', autoOpen: false,
        };
        await expect(api.agentApi.launch({ selection })).resolves.toMatchObject({
            ok: false, error: { code: 'NEEDS_APPROVAL' },
        });
        expect(mocks.connect).not.toHaveBeenCalled();

        mocks.agentControl = 'allow';
        await expect(api.agentApi.launch({ selection })).resolves.toMatchObject({
            ok: true,
            data: { accepted: true, source: 'selection' },
        });
        expect(client.request).toHaveBeenCalledWith('command.launch', {
            source: 'selection',
            selection: {
                portals: ['sso'],
                stackMode: 'frontend-dev-api',
                backendRunMode: 'background',
                backendModules: [],
                visualStudioModules: [],
                backendWatchModules: [],
                buildMode: 'dev',
                existingServerMode: 'reuse',
                verbose: false,
                autoOpen: false,
            },
        });
    });

    test('agent selection errors are structured and do not reach the launcher', async () => {
        mocks.agentControl = 'allow';
        await expect(api.agentApi.launch({
            selection: { portals: ['not-a-portal'], stackMode: 'frontend-dev-api' },
        })).resolves.toMatchObject({
            ok: false, error: { code: 'INVALID_SELECTION' },
        });
        expect(client.request).not.toHaveBeenCalledWith('command.launch', expect.anything());
    });

    test('agents can save, rename, and delete custom presets while starter presets remain read-only', async () => {
        mocks.agentControl = 'allow';
        const selection = {
            portals: ['sso'], stackMode: 'frontend-dev-api', existingServerMode: 'reuse',
            buildMode: 'dev', autoOpen: false,
        };
        await api.agentApi.launch({ selection });

        const saved = await api.agentApi.savePreset({ name: 'Agent daily' });
        expect(saved).toMatchObject({
            ok: true, data: { preset: { id: 'agent-daily', selection: expect.objectContaining({ portals: ['sso'] }) } },
        });
        saved.data.preset.selection.portals.length = 0;
        const renamed = await api.agentApi.renamePreset({ presetId: 'agent-daily', name: 'Agent weekday' });
        expect(renamed).toMatchObject({
            ok: true, data: { preset: { id: 'agent-weekday', name: 'Agent weekday', selection: { portals: ['sso'] } } },
        });
        renamed.data.preset.name = 'Changed by caller';
        expect((await api.agentApi.getPresets()).data).toContainEqual(expect.objectContaining({
            id: 'agent-weekday', name: 'Agent weekday',
        }));
        expect(storage.get('ccPortalLauncher.usage').used).toHaveProperty('agent-weekday');

        await expect(api.agentApi.renamePreset({
            presetId: 'builtin-all-dev-api', name: 'Changed starter',
        })).resolves.toMatchObject({
            ok: false, error: { code: 'PRESET_READ_ONLY' },
        });
        await expect(api.agentApi.deletePreset({ presetId: 'agent-weekday' })).resolves.toMatchObject({
            ok: true, data: { deleted: true, presetId: 'agent-weekday' },
        });
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(storage.get('ccPortalLauncher.usage').used).not.toHaveProperty('agent-weekday');
    });

    test.each([
        ['/app', '/app/Portals'],
        ['/app/Portals', '/app/Portals'],
    ])('launches a starter preset from workspace folder %s', async (folder, portals) => {
        mocks.workspaceFolders = [{ uri: { fsPath: folder } }];
        const hostPath = `${portals}/scripts/portal-launcher-host.mjs`;
        mocks.stat.mockImplementation(async (uri) => {
            if (uri.fsPath !== hostPath) throw Object.assign(new Error('Not found'), { code: 'FileNotFound' });
            return {};
        });
        await mocks.commands.get('ccPortalLauncher.preset.launch')({ presetId: 'builtin-all-dev-api' });
        expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            hostPath, cwd: portals, clientInfo: { name: 'cc-portals-vscode', version: '0.1.9' },
        }));
        expect(api.phase).toBe('running');
        expect(client.request).toHaveBeenCalledWith('command.launch', expect.objectContaining({ source: 'selection' }));
    });

    test('finds the Portals root after unrelated folders in a WSL multi-root workspace', async () => {
        const remote = { scheme: 'vscode-remote', authority: 'wsl+Ubuntu' };
        mocks.workspaceFolders = [
            { uri: { ...remote, fsPath: '/home/dev/app/e2e' } },
            { uri: { ...remote, fsPath: '/home/dev/app/Portals' } },
            { uri: { ...remote, fsPath: '/home/dev/app/Portals/common' } },
        ];
        const hostPath = '/home/dev/app/Portals/scripts/portal-launcher-host.mjs';
        mocks.stat.mockImplementation(async (uri) => {
            expect(uri).toMatchObject(remote);
            if (uri.fsPath !== hostPath) throw Object.assign(new Error('Not found'), { code: 'FileNotFound' });
            return {};
        });
        await mocks.commands.get('ccPortalLauncher.preset.launch')({ presetId: 'builtin-all-dev-api' });
        expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            hostPath, cwd: '/home/dev/app/Portals',
        }));
        expect(api.phase).toBe('running');
    });

    test('reports a missing launcher without connecting', async () => {
        mocks.stat.mockRejectedValue(Object.assign(new Error('Not found'), { code: 'FileNotFound' }));
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(api.dashboard.error).toContain('portal-launcher-host.mjs');
        expect(api.phase).toBe('idle');
    });

    test('surfaces workspace filesystem errors instead of reporting a missing launcher', async () => {
        mocks.stat.mockRejectedValue(Object.assign(new Error('Workspace access denied'), { code: 'NoPermissions' }));
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(api.dashboard.error).toBe('Workspace access denied');
        expect(api.phase).toBe('idle');
    });

    test.each([
        ['Install Dependencies', 0, 2, 'running'],
        ['Install Dependencies', 1, 1, 'idle'],
        [undefined, undefined, 1, 'idle'],
    ])('handles missing Yarn dependencies with choice %s and task exit %s', async (choice, exitCode, attempts, phase) => {
        mocks.connect.mockRejectedValueOnce(new Error("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'log-update' imported from /app/Portals/scripts/portal-launcher.mjs"));
        mocks.warning.mockResolvedValueOnce(choice);
        mocks.executeTask.mockImplementation(async (task) => {
            expect(mocks.connect).toHaveBeenCalledTimes(1);
            expect(client.request).not.toHaveBeenCalled();
            expect(task.execution).toMatchObject({
                command: 'corepack', args: ['yarn', 'install'], options: { cwd: '/app/Portals' },
            });
            mocks.taskProcessEnd({ execution: { task }, exitCode });
            return { task };
        });

        await mocks.commands.get('ccPortalLauncher.preset.launch')({ presetId: 'builtin-all-dev-api' });
        expect(mocks.readFile).toHaveBeenCalledWith({ fsPath: '/app/Portals/package.json' });
        expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('Yarn dependencies'), expect.objectContaining({ modal: true }), 'Install Dependencies');
        expect(mocks.executeTask).toHaveBeenCalledTimes(choice ? 1 : 0);
        expect(mocks.connect).toHaveBeenCalledTimes(attempts);
        expect(api.phase).toBe(phase);
        if (exitCode === 0) {
            expect(client.request).toHaveBeenCalledExactlyOnceWith('command.launch', expect.objectContaining({ source: 'selection' }));
        } else {
            expect(client.request).not.toHaveBeenCalled();
            expect(api.dashboard.error).toBe(exitCode === 1
                ? 'Portal dependency installation did not complete. Check the Install Portal Dependencies terminal and try again.'
                : null);
        }
    });

    test('keeps missing launcher source errors separate from missing packages', async () => {
        const error = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/Portals/scripts/module.mjs'";
        mocks.connect.mockRejectedValueOnce(new Error(error));
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(mocks.warning).not.toHaveBeenCalled();
        expect(mocks.executeTask).not.toHaveBeenCalled();
        expect(api.dashboard.error).toBe(error);
    });

    test('opens the configuration wizard after installing missing dependencies', async () => {
        mocks.connect.mockRejectedValueOnce(new Error("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'log-update'"));
        mocks.warning.mockResolvedValueOnce('Install Dependencies');
        mocks.executeTask.mockImplementation(async (task) => {
            expect(mocks.pickers).toHaveLength(0);
            mocks.taskProcessEnd({ execution: { task }, exitCode: 0 });
            return { task };
        });
        mocks.finish = 'save';

        await mocks.commands.get('ccPortalLauncher.configure')();
        expect(mocks.connect).toHaveBeenCalledTimes(2);
        expect(mocks.pickers.some((picker) => picker.title.endsWith('Finish'))).toBe(true);
        expect(client.request).not.toHaveBeenCalled();
        expect(api.phase).toBe('idle');
    });

    test('missing prerequisites open a process task, recheck, then launch', async () => {
        client.hello = { capabilities: { commands: ['setup.check'] } };
        client.request.mockResolvedValueOnce({ ready: false, missing: [{ name: 'Podman' }], guide: 'Install Podman',
            terminal: { command: 'node', args: ['/app/setup.mjs', '--setup'], cwd: '/app' } })
            .mockResolvedValueOnce({ ready: true }).mockResolvedValue({});
        mocks.warning.mockResolvedValueOnce('Open Setup');
        mocks.executeTask.mockImplementation(async (task) => {
            expect(client.request.mock.calls.map(([type]) => type)).toEqual(['command.setup.check']);
            expect(task.execution).toMatchObject({ command: 'node', args: ['/app/setup.mjs', '--setup'], options: { cwd: '/app' } });
            mocks.taskProcessEnd({ execution: { task }, exitCode: 0 });
            return { task };
        });
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(client.request.mock.calls.map(([type]) => type)).toEqual(['command.setup.check', 'command.setup.check', 'command.launch']);
        expect(api.phase).toBe('running');
    });

    test('cancelling prerequisite setup leaves targets unstarted and preserves history', async () => {
        client.hello = { capabilities: { commands: ['setup.check'] } };
        client.request.mockResolvedValue({ ready: false, missing: [{ name: 'Podman' }] });
        mocks.warning.mockResolvedValueOnce(undefined);
        const usage = structuredClone(storage.get('ccPortalLauncher.usage'));
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(client.request.mock.calls.map(([type]) => type)).toEqual(['command.setup.check']);
        expect(mocks.executeTask).not.toHaveBeenCalled();
        expect(api.phase).toBe('idle');
        expect(storage.get('ccPortalLauncher.usage')).toEqual(usage);
    });

    test('a failed or terminated setup task leaves the extension idle without launching', async () => {
        client.hello = { capabilities: { commands: ['setup.check'] } };
        client.request.mockResolvedValue({ ready: false, missing: [{ name: 'Podman' }],
            terminal: { command: 'node', args: ['setup'], cwd: '/app' } });
        mocks.warning.mockResolvedValueOnce('Open Setup');
        mocks.executeTask.mockImplementation(async (task) => {
            mocks.taskProcessEnd({ execution: { task }, exitCode: undefined });
            return { task };
        });
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(client.request.mock.calls.map(([type]) => type)).toEqual(['command.setup.check']);
        expect(api.phase).toBe('idle');
    });

    test('keeps the native title and a centered 32px colored logo before the dashboard', () => {
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        const title = 'Care Continuity App Launcher';
        expect(manifest.contributes.viewsContainers.activitybar[0].title).toBe(title);
        expect(manifest.contributes.views.ccPortalLauncher[0]).toMatchObject({
            name: title, contextualTitle: title, icon: 'resources/portal-launcher.svg',
        });
        expect(webview.html).toContain(`<title>${title}</title>`);
        expect(webview.html).toContain(`aria-label="${title}"`);
        expect(webview.html).not.toContain('<header');
        expect(webview.html).toContain('<div class="brand"><img src="/extension/dist/webview/logo.svg" alt="Care Continuity" width="32" height="32"></div>');
        expect(webview.html.indexOf('class="brand"')).toBeLessThan(webview.html.indexOf('<main'));
        const stylesheet = readFileSync(new URL('../resources/webview/dashboard.css', import.meta.url), 'utf8');
        expect(stylesheet).toMatch(/\.brand\s*\{[^}]*justify-content:\s*center;/);
    });

    test('updates user settings and rerenders the dashboard without connecting a host', async () => {
        await receive({ type: 'setting', key: 'presets.displayMode', value: 'compact' });
        await new Promise((resolve) => setTimeout(resolve, 70));
        expect(mocks.update).toHaveBeenCalledWith('presets.displayMode', 'compact', 1);
        expect(posted).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'render', view: expect.objectContaining({ presetDisplay: 'compact' }),
        }));
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(api.dashboard.presetDisplay).toBe('compact');
    });

    test('coalesces bursts of dashboard state renders', async () => {
        posted.mockClear();
        for (let index = 0; index < 5; index += 1) {
            mocks.onConfiguration({ affectsConfiguration: (key) => key === 'ccPortalLauncher.presets.displayMode' });
        }
        await new Promise((resolve) => setTimeout(resolve, 70));
        expect(posted).toHaveBeenCalledTimes(1);
        expect(posted).toHaveBeenCalledWith(expect.objectContaining({ type: 'render' }));
    });

    test.each(['idle', 'running'])('the title-bar gear opens display settings without configuring or disrupting a session (%s)', async (phase) => {
        if (phase === 'running') await mocks.commands.get('ccPortalLauncher.launchSaved')();
        const connections = mocks.connect.mock.calls.length;
        const requests = client.request.mock.calls.length;
        await mocks.commands.get('ccPortalLauncher.showSettings')();
        expect(mocks.executeCommand).toHaveBeenLastCalledWith('ccPortalLauncher.dashboard.focus');
        expect(posted).toHaveBeenLastCalledWith({ type: 'settings', view: api.dashboard });
        expect(mocks.connect).toHaveBeenCalledTimes(connections);
        expect(client.request).toHaveBeenCalledTimes(requests);
        expect(mocks.createQuickPick).not.toHaveBeenCalled();
        expect(api.phase).toBe(phase);
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        expect(manifest.contributes.menus['view/title']).toContainEqual({
            command: 'ccPortalLauncher.showSettings',
            when: 'view == ccPortalLauncher.dashboard',
            group: 'navigation@1',
        });
        expect(manifest.contributes.menus['view/title'].some((item) => item.command === 'ccPortalLauncher.configure')).toBe(false);
        expect(manifest.contributes.commands.filter((command) => command.icon === '$(settings-gear)').map((command) => command.command)).toEqual(['ccPortalLauncher.showSettings']);
    });

    test('rejects unknown settings and invalid display values', async () => {
        await receive({ type: 'setting', key: 'other.setting', value: 'compact' });
        await receive({ type: 'setting', key: 'presets.displayMode', value: 'invalid' });
        expect(mocks.update).not.toHaveBeenCalled();
    });

    test('the last-configuration context menu opens the existing wizard and can save without launching', async () => {
        mocks.finish = 'save';
        await mocks.commands.get('ccPortalLauncher.configuration.edit')();
        expect(mocks.pickers[0].initialSelectedValues).toEqual(['sso']);
        expect(storage.get('ccPortalLauncher.presets').find((preset) => preset.id === 'daily-updated').selection.portals).toEqual(['coordinator']);
        expect(client.request).not.toHaveBeenCalled();
        expect(client.close).toHaveBeenCalledOnce();
    });

    test('confirmed reset restores the fresh-user dashboard without affecting unrelated state or launching', async () => {
        mocks.mode = 'compact';
        storage.set('other.extension', { keep: true });
        mocks.warning.mockResolvedValueOnce('Reset to defaults');
        await receive({ type: 'command', command: 'resetDefaults' });
        expect(mocks.warning).toHaveBeenCalledWith(
            expect.stringContaining('custom presets and launch history'), { modal: true }, 'Reset to defaults',
        );
        expect(storage.has('ccPortalLauncher.presets')).toBe(false);
        expect(storage.has('ccPortalLauncher.usage')).toBe(false);
        expect(storage.get('other.extension')).toEqual({ keep: true });
        expect(mocks.update).toHaveBeenCalledExactlyOnceWith('presets.displayMode', undefined, 1);
        expect(api.dashboard).toMatchObject({ phase: 'idle', presetDisplay: 'full', hasLaunched: false, lastUsedId: null });
        expect(api.dashboard.presets).toHaveLength(3);
        expect(api.dashboard.presets.every((preset) => preset.kind === 'canned' && preset.lastUsedAt === null)).toBe(true);
        expect(posted).toHaveBeenLastCalledWith({ type: 'reset', view: api.dashboard });
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    test('cancelling reset keeps presets, history, and display preference', async () => {
        mocks.mode = 'compact';
        mocks.warning.mockResolvedValueOnce(undefined);
        await receive({ type: 'command', command: 'resetDefaults' });
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(storage.get('ccPortalLauncher.usage').last.presetId).toBe('daily');
        expect(mocks.update).not.toHaveBeenCalled();
        expect(posted).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reset' }));
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    test('reset is blocked during an active session and rechecks after confirmation', async () => {
        mocks.warning.mockImplementationOnce(async () => {
            await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
            return 'Reset to defaults';
        });
        await receive({ type: 'command', command: 'resetDefaults' });
        expect(mocks.error).toHaveBeenCalledWith('Stop the current session and close configuration before resetting defaults.');
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(storage.get('ccPortalLauncher.usage').last.presetId).toBe('daily');
        expect(mocks.update).not.toHaveBeenCalled();
        expect(client.shutdown).not.toHaveBeenCalled();
        expect(api.phase).toBe('running');
        mocks.warning.mockClear();
        await receive({ type: 'command', command: 'resetDefaults' });
        expect(mocks.warning).not.toHaveBeenCalled();
    });

    test('edits a preset without launching or leaving a duplicate, preserving its history', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'edit' });
        const presets = storage.get('ccPortalLauncher.presets');
        expect(presets).toHaveLength(1);
        expect(presets[0]).toMatchObject({
            id: 'daily-updated', name: 'Daily updated',
            selection: { portals: ['coordinator'] }, summary: 'Coordinator · Dev API',
        });
        expect(storage.get('ccPortalLauncher.usage')).toEqual({
            last: { presetId: 'daily-updated', at: 10 }, used: { 'daily-updated': 10 },
        });
        expect(mocks.pickers.at(-1).activeItems[0].value).toBe('save');
        expect(client.request).not.toHaveBeenCalled();
        expect(client.close).toHaveBeenCalledOnce();
        expect(api.phase).toBe('idle');
    });

    test('copies edited built-in presets instead of replacing them', async () => {
        await receive({ type: 'preset', presetId: 'builtin-all-dev-api', action: 'edit' });
        expect(storage.get('ccPortalLauncher.presets')).toHaveLength(2);
        expect(api.dashboard.presets.find((preset) => preset.id === 'builtin-all-dev-api').kind).toBe('canned');
        expect(client.request).not.toHaveBeenCalled();
    });

    test('cancelling the nickname leaves the preset unchanged and closes the idle host', async () => {
        mocks.input.mockResolvedValueOnce(undefined);
        await receive({ type: 'preset', presetId: 'daily', action: 'edit' });
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(client.close).toHaveBeenCalledOnce();
    });

    test('deletes custom presets after confirmation and forgets their usage', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'delete' });
        expect(mocks.warning).toHaveBeenCalledWith('Delete the preset "Daily"?', { modal: true }, 'Delete');
        expect(storage.get('ccPortalLauncher.presets')).toEqual([]);
        expect(storage.get('ccPortalLauncher.usage')).toEqual({ last: { presetId: null, at: 10 }, used: {} });
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    test('cancelling deletion keeps the preset and built-ins cannot be deleted', async () => {
        mocks.warning.mockResolvedValueOnce(undefined);
        await receive({ type: 'preset', presetId: 'daily', action: 'delete' });
        await receive({ type: 'preset', presetId: 'builtin-all-dev-api', action: 'delete' });
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(mocks.error).toHaveBeenCalledWith('Starter presets cannot be renamed or deleted.');
    });

    test('launch buttons still launch the requested preset', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        expect(client.request).toHaveBeenCalledWith('command.launch', { source: 'selection', selection: SELECTION });
        expect(api.phase).toBe('running');
    });

    test('detaches on reload and restores authoritative state without launching again', async () => {
        client.hello = { sessionId: 'persistent-test', capabilities: { persistentSession: true } };
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        const reference = storage.get('ccPortalLauncher.session');
        expect(reference).toMatchObject({ sessionId: 'persistent-test', name: 'Daily' });
        expect(reference).not.toHaveProperty('token');
        expect(context.secrets.store).toHaveBeenCalledOnce();
        expect(context.secrets.store).toHaveBeenCalledWith(
            'ccPortalLauncher.sessionToken.persistent-test', expect.any(String),
        );
        await deactivate();
        expect(client.shutdown).not.toHaveBeenCalled();
        expect(client.close).toHaveBeenCalledOnce();
        expect(storage.get('ccPortalLauncher.session')).toEqual(reference);

        const restoredExit = Promise.withResolvers();
        const snapshot = { targets: [{ id: 'sso', kind: 'frontend', status: 'ready', openable: true }] };
        const restored = {
            ...client,
            session: { ...client.session, running: true, runningSelection: { ...SELECTION, autoOpen: true } },
            exitPromise: restoredExit.promise,
            onState: (listener) => { listener(snapshot); return () => {}; },
            request: vi.fn().mockResolvedValue({}),
            close: vi.fn(() => restoredExit.resolve(0)),
        };
        mocks.reconnect.mockResolvedValue(restored);
        const reopened = await activate(context);
        expect(reopened.phase).toBe('running');
        expect(reopened.snapshot).toEqual(snapshot);
        expect(reopened.dashboard.session.name).toBe('Daily');
        expect(mocks.reconnect).toHaveBeenCalledWith(expect.objectContaining({
            ...reference, token: 'test-session-token',
        }));
        expect(context.secrets.get).toHaveBeenCalledWith('ccPortalLauncher.sessionToken.persistent-test');
        expect(restored.request).not.toHaveBeenCalled();
        expect(mocks.connect).toHaveBeenCalledOnce();
        await mocks.commands.get('ccPortalLauncher.target.stop')({ targetId: 'sso' });
        expect(restored.request).toHaveBeenCalledWith('command.target.stop', { targetId: 'sso' });
        restored.sessionEnded = true;
        restoredExit.resolve(0);
        await vi.waitFor(() => expect(reopened.phase).toBe('idle'));
        expect(storage.has('ccPortalLauncher.session')).toBe(false);
        expect(context.secrets.delete).toHaveBeenCalledWith('ccPortalLauncher.sessionToken.persistent-test');
    });

    test('a stale connection stays disconnected and cannot silently launch a duplicate', async () => {
        client.hello = { sessionId: 'persistent-test', capabilities: { persistentSession: true } };
        await receive({ type: 'command', command: 'launchSaved' });
        await deactivate();
        mocks.reconnect.mockRejectedValue(new Error('Connection refused'));
        const reopened = await activate(context);
        expect(reopened.phase).toBe('disconnected');
        expect(reopened.dashboard.error).toBe('Connection refused');
        await mocks.commands.get('ccPortalLauncher.launchSaved')();
        expect(mocks.connect).toHaveBeenCalledOnce();
        expect(reopened.phase).toBe('disconnected');
        expect(storage.has('ccPortalLauncher.session')).toBe(true);
        mocks.warning.mockResolvedValueOnce('Forget session');
        await mocks.commands.get('ccPortalLauncher.forgetSession')();
        expect(reopened.phase).toBe('idle');
        expect(storage.has('ccPortalLauncher.session')).toBe(false);
    });

    test('uncertain launch failure preserves the persistent reference for recovery', async () => {
        client.hello = { sessionId: 'persistent-test', capabilities: { persistentSession: true } };
        client.request.mockRejectedValueOnce(new Error('Timed out waiting for command.launch.'));
        await receive({ type: 'command', command: 'launchSaved' });
        expect(api.phase).toBe('disconnected');
        expect(storage.has('ccPortalLauncher.session')).toBe(true);
        expect(client.close).toHaveBeenCalledOnce();
        expect(client.shutdown).not.toHaveBeenCalled();
    });

    test('a connection-storage cleanup error does not leave a stopped session looking live', async () => {
        client.hello = { sessionId: 'persistent-test', capabilities: { persistentSession: true } };
        await receive({ type: 'command', command: 'launchSaved' });
        context.secrets.delete.mockRejectedValueOnce(new Error('Secret storage unavailable'));
        client.sessionEnded = true;
        client.close();
        await vi.waitFor(() => expect(api.phase).toBe('idle'));
        expect(api.snapshot).toBe(null);
        expect(api.dashboard.error).toBe('Secret storage unavailable');
        expect(mocks.error).toHaveBeenCalledWith('Secret storage unavailable');
    });

    test('unnamed saved launches show a host-derived name and retain it after restarting the extension', async () => {
        await receive({ type: 'command', command: 'launchSaved' });
        expect(client.request).toHaveBeenCalledWith('command.launch', { source: 'saved' });
        expect(api.dashboard.session.name).toBe('SSO · Dev API');
        expect(storage.get('ccPortalLauncher.usage').last).toMatchObject({
            presetId: null, name: 'SSO · Dev API', summary: 'SSO · Dev API',
        });
        await deactivate();
        const reopened = await activate(context);
        expect(reopened.dashboard).toMatchObject({
            phase: 'idle', lastUsedId: null,
            lastConfiguration: { name: 'SSO · Dev API', summary: 'SSO · Dev API' },
        });
        expect(mocks.connect).toHaveBeenCalledOnce();
    });

    test('unsaved configurations get a descriptive name rather than a generic saved label', async () => {
        mocks.finish = 'launch';
        await receive({ type: 'command', command: 'configure' });
        expect(api.dashboard.session.name).toBe('Coordinator · Dev API');
        expect(storage.get('ccPortalLauncher.usage').last).toMatchObject({
            presetId: null, name: 'Coordinator · Dev API', summary: 'Coordinator · Dev API',
        });
    });

    test('last-used configuration keeps its nickname and details after deleting its preset', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        await deactivate();
        await receive({ type: 'preset', presetId: 'daily', action: 'delete' });
        expect(api.dashboard).toMatchObject({
            phase: 'idle', lastUsedId: null,
            lastConfiguration: { name: 'Daily', summary: 'SSO · Dev API' },
        });
    });

    test('the session gear edits the active selection without stopping when application is cancelled', async () => {
        client.session.initialSelection = { ...SELECTION, portals: ['coordinator'] };
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        mocks.warning.mockResolvedValueOnce(undefined);
        client.request.mockClear();
        await receive({ type: 'command', command: 'editSession' });
        expect(mocks.pickers[0].initialSelectedValues).toEqual(['sso']);
        expect(mocks.pickers[0].title).toContain('Edit session configuration');
        expect(mocks.warning).toHaveBeenCalledWith(
            'Applying this configuration will stop the current session and launch it again.',
            { modal: true },
            'Apply and relaunch',
        );
        expect(client.shutdown).not.toHaveBeenCalled();
        expect(client.request).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
        expect(api.phase).toBe('running');
    });

    test('can save an edited session as a preset without stopping the session', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        mocks.finish = 'save';
        client.request.mockClear();
        await receive({ type: 'command', command: 'editSession' });
        expect(storage.get('ccPortalLauncher.presets').find((preset) => preset.id === 'daily-updated').selection.portals).toEqual(['coordinator']);
        expect(client.shutdown).not.toHaveBeenCalled();
        expect(client.request).not.toHaveBeenCalled();
        expect(api.phase).toBe('running');
    });

    test('applies edited session configuration by shutting down before relaunching', async () => {
        await receive({ type: 'preset', presetId: 'daily', action: 'launch' });
        const replacementExit = Promise.withResolvers();
        const replacement = {
            ...client,
            exitPromise: replacementExit.promise,
            request: vi.fn().mockResolvedValue({}),
            close: vi.fn(() => replacementExit.resolve(0)),
            shutdown: vi.fn(async () => replacementExit.resolve(0)),
        };
        mocks.connect.mockResolvedValueOnce(replacement);
        mocks.warning.mockResolvedValueOnce('Apply and relaunch');
        await receive({ type: 'command', command: 'editSession' });
        expect(client.shutdown).toHaveBeenCalledWith('quit', 'Configuration changed from VS Code');
        expect(replacement.request).toHaveBeenCalledWith('command.launch', {
            source: 'selection', selection: expect.objectContaining({ portals: ['coordinator'] }),
        });
        expect(client.shutdown.mock.invocationCallOrder[0]).toBeLessThan(replacement.request.mock.invocationCallOrder[0]);
        expect(storage.get('ccPortalLauncher.presets')).toEqual([PRESET]);
        expect(storage.get('ccPortalLauncher.usage').last.presetId).toBeNull();
        expect(api.phase).toBe('running');
    });
});

describe('dashboard settings and action routing', () => {
    const script = readFileSync(new URL('../resources/webview/dashboard.js', import.meta.url), 'utf8');

    function renderDashboard(phase, ui = {}) {
        const messages = [];
        const listeners = {};
        const saved = vi.fn();
        const app = { innerHTML: '', querySelector: () => null, addEventListener: (event, handler) => { listeners[event] = handler; } };
        class Button {
            dataset = { command: 'editSession' };
            closest() { return this; }
        }
        runInNewContext(script, {
            document: { getElementById: () => app, body: { setAttribute() {} } },
            window: { addEventListener: (event, handler) => { listeners[event] = handler; } },
            Element: Button,
            setInterval() {},
            acquireVsCodeApi: () => ({
                getState: () => ({ view: { phase, presets: [], groups: [], session: { name: 'Daily', label: 'Ready' } }, ui }),
                setState: saved,
                postMessage: (message) => messages.push(message),
            }),
        });
        return {
            app, messages, saved,
            click: (dataset) => listeners.click({ target: Object.assign(new Button(), { dataset }) }),
            message: (data) => listeners.message({ data }),
        };
    }

    test('the running-session edit icon still opens the configuration editor', () => {
        const { app, messages, click } = renderDashboard('running');
        expect(app.innerHTML).toContain('data-command="editSession"');
        expect(app.innerHTML).toContain('title="Edit session configuration"');
        expect(app.innerHTML).toContain('codicon-edit');
        expect(app.innerHTML).not.toContain('codicon-settings-gear');
        expect(app.innerHTML).not.toContain('data-page="settings"');
        click({ command: 'editSession' });
        expect(messages.at(-1)).toEqual({ type: 'command', command: 'editSession' });
    });

    test('the dashboard has no redundant settings gear and the session editor is disabled during startup', () => {
        const { app } = renderDashboard('idle');
        expect(app.innerHTML).not.toContain('data-page="settings"');
        expect(app.innerHTML).not.toContain('codicon-settings-gear');
        expect(app.innerHTML).toMatch(/data-command="configure"><i class="codicon codicon-add"/);
        expect(renderDashboard('launching').app.innerHTML).toMatch(/data-command="editSession"[^>]* disabled/);
    });

    test('a disconnected dashboard offers recovery rather than stale controls or launch actions', () => {
        const { app, click, messages } = renderDashboard('disconnected');
        expect(app.innerHTML).toContain('Launcher disconnected');
        expect(app.innerHTML).toContain('Processes may still be running');
        expect(app.innerHTML).not.toContain('data-command="stopAll"');
        expect(app.innerHTML).not.toContain('data-command="launchSaved"');
        click({ command: 'reconnect' });
        expect(messages.at(-1)).toEqual({ type: 'command', command: 'reconnect' });
        click({ command: 'forgetSession' });
        expect(messages.at(-1)).toEqual({ type: 'command', command: 'forgetSession' });
    });

    test.each(['idle', 'launching', 'running'])('title-bar settings navigation preserves display options, cached filters, and back navigation (%s)', (phase) => {
        const { app, message, click, saved, messages } = renderDashboard(phase, { query: 'Daily', filter: 'recent' });
        const state = { phase, presets: [], groups: [], session: { name: 'Daily', label: 'Ready' }, presetDisplay: 'compact' };
        message({ type: 'settings', view: state });
        expect(app.innerHTML).toContain('<h2>Preset settings</h2>');
        expect(app.innerHTML).toContain('aria-label="Preset display"');
        expect(app.innerHTML).toContain('data-display-mode="compact" aria-pressed="true"');
        expect(app.innerHTML).toContain('data-command="resetDefaults"');
        expect(app.innerHTML).not.toContain('codicon-settings-gear');
        click({ displayMode: 'full' });
        expect(messages.at(-1)).toEqual({ type: 'setting', key: 'presets.displayMode', value: 'full' });
        message({ type: 'render', view: { ...state, presetDisplay: 'full' } });
        expect(app.innerHTML).toContain('<h2>Preset settings</h2>');
        click({ page: 'dashboard' });
        expect(app.innerHTML).not.toContain('<h2>Preset settings</h2>');
        expect(app.innerHTML).toContain(phase === 'idle' ? 'data-command="configure"' : 'data-command="editSession"');
        expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ ui: { page: 'dashboard', query: 'Daily', filter: 'recent' } }));
    });

    test.each(['full', 'compact'])('launch cards have no inline edit control but preserve preset context menus in %s display', (presetDisplay) => {
        const { app, message, messages, click } = renderDashboard('idle');
        const presets = [
            { id: 'daily', name: 'Daily', summary: 'SSO', kind: 'custom' },
            { id: 'starter', name: 'All portals', summary: 'Dev API', kind: 'canned' },
        ];
        message({ type: 'render', view: { phase: 'idle', presets, lastUsedId: 'daily', hasLaunched: true, presetDisplay } });
        expect([...app.innerHTML.matchAll(/data-preset-action="launch"/g)]).toHaveLength(2);
        expect(app.innerHTML).not.toContain('data-preset-action="edit"');
        expect(app.innerHTML).not.toContain('codicon-edit');
        expect(app.innerHTML).toContain('&#34;presetId&#34;:&#34;daily&#34;');
        expect(app.innerHTML).toContain('&#34;presetId&#34;:&#34;starter&#34;');
        expect(app.innerHTML).toContain('&#34;ccBuiltIn&#34;:true');
        click({ preset: 'daily', presetAction: 'launch' });
        expect(messages.at(-1)).toEqual({ type: 'preset', presetId: 'daily', action: 'launch' });
    });

    test('settings retain edit and delete controls while right-click Edit remains contributed for all launch cards', () => {
        const { app, message } = renderDashboard('idle', { page: 'settings' });
        message({ type: 'render', view: { phase: 'idle', presets: [{ id: 'daily', name: 'Daily', summary: 'SSO', kind: 'custom' }] } });
        expect(app.innerHTML).toContain('data-preset-action="edit"');
        expect(app.innerHTML).toContain('data-preset-action="delete"');
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
        const menu = manifest.contributes.menus['webview/context'];
        expect(menu).toContainEqual(expect.objectContaining({
            command: 'ccPortalLauncher.preset.edit',
            when: "webviewId == 'ccPortalLauncher.dashboard' && ccSection == 'preset'",
        }));
        expect(menu).toContainEqual(expect.objectContaining({
            command: 'ccPortalLauncher.configuration.edit',
            when: "webviewId == 'ccPortalLauncher.dashboard' && ccSection == 'configuration'",
        }));
    });

    test.each([false, true])('shows helper text without a last-used placeholder when no launch item exists (history flag: %s)', (hasLaunched) => {
        const { app, message } = renderDashboard('idle');
        message({ type: 'render', view: {
            phase: 'idle', hasLaunched, lastUsedId: null, lastConfiguration: null,
            presets: [{ id: 'starter', name: 'All portals', summary: 'Dev API', kind: 'canned', lastUsedAt: null }],
        } });
        expect(app.innerHTML).toContain('<ol class="help">');
        expect(app.innerHTML).toContain('Launch a <b>canned</b> preset');
        expect(app.innerHTML).not.toContain('<span>Last used</span>');
        expect(app.innerHTML).not.toContain('<span>Get started</span>');
        expect(app.innerHTML).not.toContain('preset default');
        expect(app.innerHTML).not.toContain('data-command="launchSaved"');
        expect(app.innerHTML).toContain('data-command="configure"');
        expect(app.innerHTML).toContain('All portals</span>');
    });

    test('shows last used only after an actual configuration is available', () => {
        const { app, message } = renderDashboard('idle');
        message({ type: 'render', view: {
            phase: 'idle', hasLaunched: true, presets: [],
            lastConfiguration: { name: 'Daily', summary: 'SSO' },
        } });
        expect(app.innerHTML).toContain('<span>Last used</span>');
        expect(app.innerHTML).toContain('Daily</span>');
        expect(app.innerHTML).not.toContain('<ol class="help">');
        message({ type: 'render', view: {
            phase: 'idle', hasLaunched: true, lastUsedId: 'daily',
            presets: [{ id: 'daily', name: 'Daily', summary: 'SSO', kind: 'custom' }],
        } });
        expect(app.innerHTML).toContain('<span>Last used</span>');
        expect(app.innerHTML).toContain('data-preset="daily"');
        expect(app.innerHTML).not.toContain('<ol class="help">');
    });

    test('last-used cards render the configuration name and summary in full and compact modes', () => {
        const { app, message } = renderDashboard('idle');
        const state = {
            phase: 'idle', presets: [], hasLaunched: true,
            lastConfiguration: { name: 'Patients & API', summary: 'Tasks <watch>' },
        };
        message({ type: 'render', view: { ...state, presetDisplay: 'full' } });
        expect(app.innerHTML).toContain('Patients &#38; API</span>');
        expect(app.innerHTML).toContain('<span class="sub">Tasks &#60;watch&#62;</span>');
        expect(app.innerHTML).toContain('aria-label="Launch Patients &#38; API"');
        expect(app.innerHTML).not.toContain('Saved configuration');
        expect(app.innerHTML).not.toContain('codicon-edit');
        expect(app.innerHTML).toContain('&#34;ccSection&#34;:&#34;configuration&#34;');
        message({ type: 'render', view: { ...state, presetDisplay: 'compact' } });
        expect(app.innerHTML).toContain('title="Tasks &#60;watch&#62;" tabindex="0">Patients &#38; API</span>');
        expect(app.innerHTML).not.toContain('<span class="sub">');
        expect(app.innerHTML).toContain('data-command="launchSaved"');
        expect(app.innerHTML).not.toContain('codicon-edit');
        expect(app.innerHTML).toContain('&#34;ccSection&#34;:&#34;configuration&#34;');
    });

    test('reset in settings routes to the controller and clears cached navigation, search, and filters', () => {
        const { app, messages, saved, click, message } = renderDashboard('idle', { page: 'settings', query: 'Daily', filter: 'recent' });
        expect(app.innerHTML).toContain('data-command="resetDefaults"');
        expect(app.innerHTML).toContain('codicon-discard');
        click({ command: 'resetDefaults' });
        expect(messages.at(-1)).toEqual({ type: 'command', command: 'resetDefaults' });
        message({ type: 'reset', view: { phase: 'idle', presets: [], presetDisplay: 'full', hasLaunched: false } });
        expect(app.innerHTML).toContain('<ol class="help">');
        expect(app.innerHTML).not.toContain('<span>Last used</span>');
        expect(app.innerHTML).not.toContain('data-command="resetDefaults"');
        expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ ui: { page: 'dashboard', query: '', filter: '' } }));
        const restored = renderDashboard('idle', saved.mock.calls.at(-1)[0].ui);
        expect(restored.app.innerHTML).toContain('<ol class="help">');
        expect(restored.app.innerHTML).not.toContain('<span>Last used</span>');
        expect(renderDashboard('running', { page: 'settings' }).app.innerHTML).toMatch(/data-command="resetDefaults"[^>]* disabled/);
    });
});
