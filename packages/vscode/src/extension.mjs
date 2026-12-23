import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import * as vscode from 'vscode';

import { connectToLauncherHost, ensureLauncherSetup, reconnectToLauncherHost, stackModeSupportsVisualStudio } from '@cc-dayers/portal-protocol';
import { validateLaunchSelection } from '@cc-dayers/portal-protocol/selection';
import { AgentApiError, createAgentApi, createLogBuffer } from './agent-api.mjs';
import { createAgentIpcServer } from './agent-ipc.mjs';
import * as model from './launcher-model.mjs';
import { createUpdateCommand } from './extension-updates.mjs';
import { createStashCommands } from './stash-commands.mjs';

const VIEW_ID = 'ccPortalLauncher.dashboard';
const PRESETS_KEY = 'ccPortalLauncher.presets';
const USAGE_KEY = 'ccPortalLauncher.usage';
const SESSION_KEY = 'ccPortalLauncher.session';
const SESSION_TOKEN_KEY = 'ccPortalLauncher.sessionToken';
const PRESET_DISPLAY_SETTING = 'ccPortalLauncher.presets.displayMode';
const WEBVIEW_COMMANDS = new Set([
    'launchSaved',
    'configure',
    'editSession',
    'resetDefaults',
    'restartAll',
    'stopAll',
    'addBackend',
    'savePreset',
    'showLogs',
    'reconnect',
    'forgetSession',
]);

let activeSession;

export async function runSetupTask(terminal, { name = 'Launcher prerequisite setup', useShell = false } = {}) {
    if (!terminal?.command || !Array.isArray(terminal.args) || !terminal.cwd) {
        throw new Error('The launcher did not provide a setup terminal command.');
    }
    const definition = { type: 'ccPortalLauncherSetup', setupId: crypto.randomUUID() };
    const Execution = useShell ? vscode.ShellExecution : vscode.ProcessExecution;
    const task = new vscode.Task(
        definition, vscode.TaskScope.Workspace, name, 'Portal Launcher',
        new Execution(terminal.command, terminal.args, { cwd: terminal.cwd }), [],
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, focus: true };
    let resolveCompleted;
    const completed = new Promise((resolve) => { resolveCompleted = resolve; });
    const matches = (event) => event.execution.task.definition.setupId === definition.setupId;
    const processListener = vscode.tasks.onDidEndTaskProcess((event) => {
        if (matches(event)) resolveCompleted(event.exitCode === 0);
    });
    const taskListener = vscode.tasks.onDidEndTask((event) => {
        if (matches(event)) resolveCompleted(false);
    });
    try {
        await vscode.tasks.executeTask(task);
        return await completed;
    } finally {
        processListener.dispose();
        taskListener.dispose();
    }
}

export async function activate(context) {
    const output = vscode.window.createOutputChannel('CareContinuity Portal Launcher', { log: true });
    const clientInfo = {
        name: 'cc-portals-vscode',
        version: context.extension?.packageJSON?.version ?? '0.0.0',
    };
    const state = { phase: 'idle', snapshot: null, selection: null, sessionName: '', error: null };
    const logs = createLogBuffer();
    let webviewView;
    let connecting;
    let renderTimer;
    let agentRevision = 0;
    let agentStateSignature = '';

    const getPresets = () => context.workspaceState.get(PRESETS_KEY, []);
    const setPresets = async (presets) => {
        await context.workspaceState.update(PRESETS_KEY, presets);
        render();
    };
    const getUsage = () => context.workspaceState.get(USAGE_KEY, model.EMPTY_USAGE);
    const setUsage = async (usage) => {
        await context.workspaceState.update(USAGE_KEY, usage);
        render();
    };
    const presetIdByName = (name) => getPresets().find((preset) => preset.name === name)?.id ?? null;

    function dashboardView() {
        return model.buildDashboardView({
            ...state,
            presets: getPresets(),
            usage: getUsage(),
            choices: activeSession?.client.session?.choices,
            presetDisplay: vscode.workspace.getConfiguration('ccPortalLauncher').get('presets.displayMode', 'full'),
        });
    }

    function render() {
        getAgentState();
        if (!webviewView) return;
        const targets = state.snapshot?.targets ?? [];
        const failed = targets.filter((target) => target.status === 'failed').length;
        webviewView.badge = failed ? { value: failed, tooltip: `${failed} failed` } : undefined;
        webviewView.description = state.phase === 'idle'
            ? undefined
            : state.phase === 'disconnected'
                ? 'Disconnected'
                : state.snapshot ? model.sessionLabel(state.snapshot) : 'Connecting';
        if (!webviewView.visible) return;
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = undefined;
            if (!webviewView?.visible) return;
            void webviewView.webview.postMessage({ type: 'render', view: dashboardView() });
        }, 50);
    }

    function setPhase(phase, patch = {}) {
        Object.assign(state, { phase }, patch);
        void setSessionContext(phase === 'idle' || phase === 'disconnected' ? phase : 'running');
        render();
    }

    function getAgentState() {
        const view = {
            phase: state.phase,
            connected: Boolean(activeSession),
            running: Boolean(activeSession?.launched),
            selection: state.selection,
            sessionName: state.sessionName,
            snapshot: state.snapshot,
            error: state.error,
            choices: activeSession?.client.session?.choices ?? null,
        };
        const signature = JSON.stringify(view);
        if (signature !== agentStateSignature) {
            agentStateSignature = signature;
            agentRevision += 1;
        }
        return view;
    }

    async function connect({ agent = false } = {}) {
        if (activeSession) return activeSession;
        if (connecting) return connecting;
        connecting = openConnection({ agent });
        try {
            return await connecting;
        } finally {
            connecting = undefined;
        }
    }

    async function openConnection({ agent = false } = {}) {
        const saved = context.workspaceState.get(SESSION_KEY);
        const hostUri = await findLauncherHost();
        if (!hostUri) {
            const message = 'Open the application repository or Portals folder containing scripts/portal-launcher-host.mjs.';
            throw agent ? new AgentApiError('NO_LAUNCHER_HOST', message) : new Error(message);
        }

        const hostPath = resolveHostPath(context, hostUri);
        let reference = saved;
        let client;
        if (saved) {
            if (saved.hostPath !== hostPath) throw new Error('The saved launcher belongs to a different application workspace. Forget the session before launching here.');
            const token = await context.secrets.get(`${SESSION_TOKEN_KEY}.${saved.sessionId}`);
            if (!token) throw new Error('The saved launcher connection key is missing. Forget the session before launching again.');
            client = await reconnectToLauncherHost({ ...saved, token, clientInfo });
        } else {
            const id = crypto.randomUUID();
            const endpoint = process.platform === 'win32'
                ? `\\\\.\\pipe\\cc-portals-${id}`
                : path.join(os.tmpdir(), `cc-portals-${id}.sock`);
            const token = crypto.randomBytes(32).toString('hex');
            const options = {
                hostPath,
                cwd: path.dirname(path.dirname(hostPath)),
                runtimePath: 'node',
                clientInfo,
                persistentSession: { endpoint, token },
            };
            try {
                client = await connectToLauncherHost(options);
            } catch (error) {
                if (hostPath !== hostUri.fsPath || !isMissingLauncherPackage(error)) throw error;
                if (agent) {
                    throw new AgentApiError(
                        'SETUP_REQUIRED',
                        `Install the launcher workspace dependencies with corepack yarn install in ${options.cwd}.`,
                    );
                }
                const projectUri = vscode.Uri.joinPath(hostUri, '..', '..');
                const manifest = await readYarnProject(projectUri);
                if (!manifest) throw error;
                output.error(error.message);
                const requirement = manifest.engines?.node ? ` Use Node.js ${manifest.engines.node}.` : '';
                const choice = await vscode.window.showWarningMessage(
                    'The Portal Launcher needs its Yarn dependencies installed.',
                    {
                        modal: true,
                        detail: `Run corepack yarn install in ${options.cwd}.${requirement}\n\nSee the Portals README for Corepack and private registry setup.`,
                    },
                    'Install Dependencies',
                );
                if (choice !== 'Install Dependencies') return null;
                const installed = await runSetupTask(
                    { command: 'corepack', args: ['yarn', 'install'], cwd: options.cwd },
                    { name: 'Install Portal Dependencies', useShell: true },
                );
                if (!installed) {
                    throw new Error('Portal dependency installation did not complete. Check the Install Portal Dependencies terminal and try again.');
                }
                client = await connectToLauncherHost(options);
            }
            if (client.hello?.capabilities?.persistentSession) {
                reference = { endpoint, sessionId: client.hello.sessionId, hostPath, name: state.sessionName };
                try {
                    await context.secrets.store(`${SESSION_TOKEN_KEY}.${reference.sessionId}`, token);
                    await context.workspaceState.update(SESSION_KEY, reference);
                } catch (error) {
                    client.close();
                    throw error;
                }
            }
        }
        const session = { client, launched: client.session?.running === true, reference, disposables: [] };
        activeSession = session;
        render();
        if (session.launched) {
            setPhase('running', {
                selection: client.session.runningSelection,
                sessionName: reference?.name || model.selectionSummary(client.session.runningSelection, client.session.choices),
                error: null,
            });
        }
        session.disposables.push(
            client.onState((snapshot) => {
                state.snapshot = snapshot;
                render();
            }),
            client.onLog((entry) => {
                logs.push(entry);
                writeLog(output, entry);
            }),
            client.onError((error) => {
                output.error(error?.message || 'Launcher protocol error');
                state.error = error?.message || 'Launcher protocol error';
                render();
            }),
        );
        session.finished = client.exitPromise.then(async (exitCode) => {
            if (activeSession !== session) return;
            output.info(`Launcher session exited with code ${exitCode}.`);
            if (session.reference && !client.sessionEnded) {
                releaseSession(session);
                setPhase('disconnected', {
                    snapshot: null,
                    error: 'The launcher connection was lost. Processes may still be running. Reconnect before launching again.',
                });
                return;
            }
            if (session.reference) await clearSessionReference();
            releaseSession(session);
            setPhase('idle', {
                snapshot: null,
                selection: null,
                sessionName: '',
                error: session.launched && exitCode !== 0 ? `The launcher exited with code ${exitCode}. See the log for details.` : state.error,
            });
        });
        void session.finished.catch((error) => {
            if (activeSession === session) {
                releaseSession(session);
                setPhase(context.workspaceState.get(SESSION_KEY) ? 'disconnected' : 'idle', {
                    snapshot: null, selection: null, sessionName: '', error: error?.message || String(error),
                });
            }
            showError(error);
        });
        return session;
    }

    async function clearSessionReference() {
        const reference = context.workspaceState.get(SESSION_KEY);
        await context.workspaceState.update(SESSION_KEY, undefined);
        if (reference) await context.secrets.delete(`${SESSION_TOKEN_KEY}.${reference.sessionId}`);
    }

    async function disconnectIdle(session) {
        if (session.launched || activeSession !== session) return;
        releaseSession(session);
        session.client.close();
        if (session.reference) await clearSessionReference();
    }

    async function launch({ source, selection, name, presetId = null, agent = false }) {
        if (activeSession?.launched) {
            throw new AgentApiError('SESSION_RUNNING', 'A launcher session is already running.');
        }
        if (connecting || state.phase === 'connecting') {
            throw new AgentApiError('BUSY', 'The launcher is already connecting.', { retryable: true });
        }
        setPhase('connecting', { error: null, snapshot: null, sessionName: name });
        let session;
        try {
            session = await connect({ agent });
            if (!session) {
                setPhase('idle', { sessionName: '' });
                return false;
            }
            if (session.launched) {
                if (agent) return true;
                return;
            }
            const choices = session.client.session?.choices;
            const resolved =
                source === 'saved'
                    ? session.client.session?.initialSelection
                    : agent
                        ? validateLaunchSelection(
                            selection?.portals === 'all'
                                ? { ...selection, portals: (choices?.portals ?? []).map((choice) => choice.value) }
                                : selection,
                            choices,
                        )
                        : model.resolvePresetSelection(selection, choices);
            const summary = model.selectionSummary(resolved, choices);
            const launchName = name || summary || 'Last launch';
            const payload = source === 'saved' ? { source: 'saved' } : { source: 'selection', selection: resolved };
            const ready = await ensureLauncherSetup(session.client, payload, async (setup) => {
                if (agent) {
                    throw new AgentApiError(
                        'SETUP_REQUIRED',
                        setup.guide || 'Launcher prerequisites are missing; complete setup in VS Code before launching.',
                    );
                }
                output.info(setup.guide || 'Launcher setup is required.');
                const choice = await vscode.window.showWarningMessage(
                    `Launcher setup needs: ${(setup.missing ?? []).map((tool) => tool.name).join(', ')}. Open setup in a terminal? Installation requires your confirmation.`,
                    { modal: true, detail: setup.guide },
                    'Open Setup',
                );
                if (choice !== 'Open Setup') return false;
                return runSetupTask(setup.terminal);
            });
            if (!ready) {
                await disconnectIdle(session);
                setPhase('idle', { snapshot: null, selection: null, sessionName: '', error: null });
                return false;
            }
            session.launched = true;
            if (session.reference) {
                session.reference = { ...session.reference, name: launchName };
                await context.workspaceState.update(SESSION_KEY, session.reference);
            }
            setPhase('launching', { selection: structuredClone(resolved ?? null), sessionName: launchName });
            await session.client.request(
                'command.launch',
                payload,
            );
            setPhase('running');
            await setUsage(model.recordUse(getUsage(), presetId, Date.now(), { name: launchName, summary }));
            return true;
        } catch (error) {
            if (session) {
                if (session.reference && session.launched) {
                    releaseSession(session);
                    session.client.close();
                } else {
                    session.launched = false;
                    await disconnectIdle(session);
                }
            }
            setPhase(context.workspaceState.get(SESSION_KEY) ? 'disconnected' : 'idle', {
                snapshot: null, selection: null, error: error?.message || String(error),
            });
            throw error;
        }
    }

    async function configure(seed, presetName, editingId = null) {
        if (activeSession?.launched) throw new Error('Stop the current session before configuring another launch.');
        if (connecting || state.phase === 'connecting') throw new Error('The launcher is already connecting.');
        const session = await connect();
        if (!session) return;
        try {
            if (session.launched) throw new Error('The previous launcher session was reconnected. Stop it before configuring another launch.');
            const result = await collectSelection(
                session.client.session,
                seed
                    ? model.resolvePresetSelection(seed, session.client.session?.choices)
                    : session.client.session?.initialSelection ?? session.client.session?.savedConfig,
                { editing: Boolean(seed) },
            );
            if (!result) return;

            let name = presetName || '';
            let presetId = null;
            if (result.save) {
                const saved = await promptPresetName(presetName);
                if (saved === undefined) return;
                name = saved;
                await savePreset(saved, result.selection, session.client.session?.choices, editingId);
                presetId = presetIdByName(saved);
            }
            if (result.launch) await launch({ source: 'selection', selection: result.selection, name, presetId });
        } finally {
            await disconnectIdle(session);
        }
    }

    async function editSession() {
        const session = requireRunningSession();
        if (!state.selection) throw new Error('The launcher did not report the running selection.');
        const choices = session.client.session?.choices;
        const sessionName = state.sessionName;
        const result = await collectSelection(session.client.session, structuredClone(state.selection), { relaunch: true });
        if (!result) return;

        let name = sessionName;
        let presetId = null;
        if (result.save) {
            const saved = await promptPresetName(sessionName);
            if (saved === undefined) return;
            name = saved;
            await savePreset(name, result.selection, choices);
            presetId = presetIdByName(name);
        }
        if (!result.launch) return;

        const confirmed = await vscode.window.showWarningMessage(
            'Applying this configuration will stop the current session and launch it again.',
            { modal: true },
            'Apply and relaunch',
        );
        if (confirmed !== 'Apply and relaunch') return;
        if (requireRunningSession() !== session) throw new Error('The session changed while editing. Open its configuration again.');
        await session.client.shutdown('quit', 'Configuration changed from VS Code');
        await session.finished;
        await launch({ source: 'selection', selection: result.selection, name, presetId });
    }

    async function savePreset(name, selection, choices, editingId = null) {
        const presets = editingId ? model.renamePreset(getPresets(), editingId, name) : getPresets();
        await setPresets(
            model.upsertPreset(presets, {
                name,
                selection,
                summary: model.selectionSummary(selection, choices),
            }),
        );
        if (editingId && editingId !== presetIdByName(name)) {
            await setUsage(model.moveUsage(getUsage(), editingId, presetIdByName(name)));
        }
        void vscode.window.showInformationMessage(`Saved preset "${name.trim()}".`);
    }

    async function saveRunningPreset() {
        const session = requireRunningSession();
        if (!state.selection) throw new Error('The launcher did not report the running selection.');
        const name = await promptPresetName(state.sessionName);
        if (name === undefined) return;
        await savePreset(name, state.selection, session.client.session?.choices);
        await setUsage(model.recordUse(getUsage(), presetIdByName(name), Date.now(), {
            name: name.trim(), summary: model.selectionSummary(state.selection, session.client.session?.choices),
        }));
        state.sessionName = name.trim();
        if (session.reference) {
            session.reference = { ...session.reference, name: state.sessionName };
            await context.workspaceState.update(SESSION_KEY, session.reference);
        }
        render();
    }

    async function addBackend() {
        const session = requireRunningSession();
        const choices = session.client.session?.choices;
        const modules = model.backendAdditionChoices(state.selection, choices);
        if (modules.length === 0) throw new Error('Every backend module is already part of this session.');

        const module = await pickSimple('Add backend module (1/2)', 'Choose a module to add to this session', modules);
        if (module === undefined) return;
        const label = modules.find((choice) => choice.value === module)?.label ?? module;
        const runModes = [
            { label: 'Background', icon: 'terminal', description: 'Artifact build, lowest memory', value: { runMode: 'background', watch: false } },
            { label: 'Background with hot reload', icon: 'flame', description: 'dotnet watch', value: { runMode: 'background', watch: true } },
        ];
        if (choices?.visualStudioAvailable && stackModeSupportsVisualStudio(choices.stackModes, state.selection?.stackMode)) {
            runModes.push({ label: 'Visual Studio', icon: 'debug-alt', description: 'Opens the solution for debugging', value: { runMode: 'vs', watch: false } });
        }
        const mode = await pickSimple(`Add ${label} (2/2)`, `How should ${label} run?`, runModes);
        if (mode === undefined) return;

        const request = { module, ...mode };
        await vscode.window.withProgress(
            { location: { viewId: VIEW_ID }, title: `Adding ${label}` },
            () => session.client.request('command.backend.add', request),
        );
        state.selection = model.applyBackendAddition(state.selection, request);
        render();
    }

    function presetFromContext(context) {
        const preset = model.findPreset(getPresets(), context?.presetId);
        if (!preset) throw new Error('That preset no longer exists.');
        return preset;
    }

    function savedPresetFromContext(context) {
        const preset = presetFromContext(context);
        if (model.BUILT_IN_PRESETS.includes(preset)) throw new Error('Starter presets cannot be renamed or deleted.');
        return preset;
    }

    async function renamePresetFromContext(context) {
        const preset = savedPresetFromContext(context);
        const name = await promptPresetName(preset.name, 'Rename preset');
        if (name === undefined) return;
        const renamed = model.renamePreset(getPresets(), preset.id, name);
        await setUsage(model.moveUsage(getUsage(), preset.id, renamed.find((candidate) => candidate.name === name).id));
        await setPresets(renamed);
    }

    async function deletePresetFromContext(context) {
        const preset = savedPresetFromContext(context);
        const confirmed = await vscode.window.showWarningMessage(
            `Delete the preset "${preset.name}"?`,
            { modal: true },
            'Delete',
        );
        if (confirmed !== 'Delete') return;
        await setUsage(model.moveUsage(getUsage(), preset.id, null));
        await setPresets(model.removePreset(getPresets(), preset.id));
    }

    async function resetDefaults() {
        if (state.phase !== 'idle' || activeSession) {
            throw new Error('Stop the current session and close configuration before resetting defaults.');
        }
        const confirmed = await vscode.window.showWarningMessage(
            'Reset launcher defaults? This deletes this workspace\'s custom presets and launch history and resets your preset display preference. Application launcher configuration is not changed.',
            { modal: true },
            'Reset to defaults',
        );
        if (confirmed !== 'Reset to defaults') return;
        if (state.phase !== 'idle' || activeSession) {
            throw new Error('Stop the current session and close configuration before resetting defaults.');
        }
        await context.workspaceState.update(PRESETS_KEY, undefined);
        await context.workspaceState.update(USAGE_KEY, undefined);
        await vscode.workspace.getConfiguration('ccPortalLauncher').update(
            'presets.displayMode', undefined, vscode.ConfigurationTarget.Global,
        );
        state.error = null;
        render();
        await webviewView?.webview.postMessage({ type: 'reset', view: dashboardView() });
    }

    async function targetCommand(targetId, action) {
        if (!model.isAllowedTargetAction(state.snapshot, targetId, action)) return;
        if (action === 'logs') {
            output.show(true);
            return;
        }
        await requireRunningSession().client.request(`command.target.${action}`, { targetId });
    }

    const commands = {
        reconnect: async () => {
            if (activeSession) throw new Error('The launcher is already connected.');
            if (!context.workspaceState.get(SESSION_KEY)) throw new Error('There is no saved launcher session to reconnect.');
            setPhase('connecting', { error: null });
            try {
                const session = await connect();
                if (!session.launched) {
                    await disconnectIdle(session);
                    setPhase('idle', { snapshot: null, selection: null });
                }
            } catch (error) {
                setPhase('disconnected', { snapshot: null, error: error?.message || String(error) });
                throw error;
            }
        },
        forgetSession: async () => {
            if (activeSession || connecting) throw new Error('Disconnect the current session before forgetting it.');
            const confirmed = await vscode.window.showWarningMessage(
                'Forget this launcher connection? This does not stop any surviving processes. Stop them separately before launching replacements.',
                { modal: true }, 'Forget session',
            );
            if (confirmed !== 'Forget session') return;
            if (activeSession || connecting) throw new Error('The connection changed while confirming. Disconnect it before forgetting the session.');
            await clearSessionReference();
            setPhase('idle', { snapshot: null, selection: null, sessionName: '', error: null });
        },
        launchSaved: () => launch({ source: 'saved' }),
        configure: () => configure(),
        showSettings: async () => {
            await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
            if (renderTimer) clearTimeout(renderTimer);
            renderTimer = undefined;
            await webviewView?.webview.postMessage({ type: 'settings', view: dashboardView() });
        },
        editSession,
        resetDefaults,
        restartAll: () => requireRunningSession().client.request('command.session.restart-all'),
        stopAll: () =>
            requireSession().client.request('command.session.shutdown', {
                cause: 'quit',
                reason: 'Stopped from VS Code',
            }),
        addBackend,
        savePreset: saveRunningPreset,
        showLogs: () => output.show(),
        checkForUpdates: createUpdateCommand(context, output),
    };
    // Invoked from native webview/context menus; VS Code passes the element's data-vscode-context as the argument.
    const contextCommands = {
        'configuration.edit': () => configure(),
        'preset.launch': (context) => {
            const preset = presetFromContext(context);
            return launch({ source: 'selection', selection: preset.selection, name: preset.name, presetId: preset.id });
        },
        'preset.edit': (context) => {
            const preset = presetFromContext(context);
            const builtIn = model.BUILT_IN_PRESETS.includes(preset);
            return configure(structuredClone(preset.selection), builtIn ? '' : preset.name, builtIn ? null : preset.id);
        },
        'preset.rename': renamePresetFromContext,
        'preset.delete': deletePresetFromContext,
        ...Object.fromEntries(
            ['open', 'start', 'stop', 'restart', 'logs'].map((action) => [
                `target.${action}`,
                (context) => targetCommand(context?.targetId, action),
            ]),
        ),
    };

    async function agentLaunch(options) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Launch options must be an object.');
        }
        if (Object.keys(options).some((key) => !['saved', 'presetId', 'selection', 'name'].includes(key))) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Launch options contain unsupported fields.');
        }
        const choices = [
            options.saved === true,
            typeof options.presetId === 'string',
            options.selection !== undefined,
        ].filter(Boolean).length;
        if (choices !== 1) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Specify exactly one of saved, presetId, or selection.');
        }
        if (options.saved === true) {
            await launch({ source: 'saved', agent: true });
            return { accepted: true, source: 'saved' };
        }
        if (options.presetId !== undefined) {
            if (!options.presetId || typeof options.presetId !== 'string') {
                throw new AgentApiError('INVALID_ARGUMENT', 'presetId must be a non-empty string.');
            }
            const preset = model.findPreset(getPresets(), options.presetId);
            if (!preset) throw new AgentApiError('NOT_FOUND', 'That preset no longer exists.');
            await launch({
                source: 'selection',
                selection: preset.selection,
                name: preset.name,
                presetId: preset.id,
                agent: true,
            });
            return { accepted: true, source: 'preset', presetId: preset.id };
        }
        if (options.name !== undefined && typeof options.name !== 'string') {
            throw new AgentApiError('INVALID_ARGUMENT', 'name must be a string.');
        }
        await launch({
            source: 'selection',
            selection: options.selection,
            name: options.name,
            agent: true,
        });
        return { accepted: true, source: 'selection' };
    }

    async function agentTarget(options) {
        if (!options || typeof options.targetId !== 'string' || typeof options.action !== 'string') {
            throw new AgentApiError('INVALID_ARGUMENT', 'targetId and action are required.');
        }
        if (Object.keys(options).some((key) => !['targetId', 'action'].includes(key))) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Target options contain unsupported fields.');
        }
        if (!['open', 'start', 'stop', 'restart'].includes(options.action)) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Supported target actions are open, start, stop, and restart.');
        }
        if (!options.targetId || !model.isAllowedTargetAction(state.snapshot, options.targetId, options.action)) {
            throw new AgentApiError('TARGET_ACTION_NOT_ALLOWED', `Cannot ${options.action} target "${options.targetId}" in its current state.`);
        }
        const result = await requireRunningSession().client.request(
            `command.target.${options.action}`,
            { targetId: options.targetId },
        );
        return result;
    }

    async function agentAddBackend(options) {
        if (!options || typeof options.module !== 'string' ||
            !['background', 'vs'].includes(options.runMode) ||
            (options.watch !== undefined && typeof options.watch !== 'boolean')) {
            throw new AgentApiError('INVALID_ARGUMENT', 'module, runMode, and an optional boolean watch are required.');
        }
        if (Object.keys(options).some((key) => !['module', 'runMode', 'watch'].includes(key))) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Backend options contain unsupported fields.');
        }
        if (options.runMode === 'vs' && options.watch) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Visual Studio modules cannot use background hot reload.');
        }
        const session = requireRunningSession();
        const choices = session.client.session?.choices;
        if (!model.backendAdditionChoices(state.selection, choices).some((choice) => choice.value === options.module)) {
            throw new AgentApiError('INVALID_SELECTION', `Backend module "${options.module}" is unavailable or already selected.`);
        }
        if (options.runMode === 'vs' &&
            (!choices?.visualStudioAvailable ||
                !stackModeSupportsVisualStudio(choices.stackModes, state.selection?.stackMode))) {
            throw new AgentApiError('INVALID_SELECTION', 'Visual Studio is not available for this session.');
        }
        const request = { module: options.module, runMode: options.runMode, watch: options.watch === true };
        const result = await session.client.request('command.backend.add', request);
        state.selection = model.applyBackendAddition(state.selection, request);
        render();
        return { ...result, selection: structuredClone(state.selection) };
    }

    async function agentSavePreset(options) {
        if (!options || typeof options !== 'object' || Array.isArray(options) ||
            Object.keys(options).some((key) => !['name', 'selection'].includes(key)) ||
            typeof options.name !== 'string' || !options.name.trim()) {
            throw new AgentApiError('INVALID_ARGUMENT', 'A non-empty preset name and optional selection are required.');
        }
        const session = requireRunningSession();
        const choices = session.client.session?.choices;
        const selection = validateLaunchSelection(options.selection ?? state.selection, choices);
        const summary = model.selectionSummary(selection, choices);
        await setPresets(model.upsertPreset(getPresets(), {
            name: options.name,
            selection,
            summary,
        }));
        const presetId = presetIdByName(options.name.trim());
        await setUsage(model.recordUse(getUsage(), presetId, Date.now(), {
            name: options.name.trim(),
            summary,
        }));
        state.sessionName = options.name.trim();
        if (session.reference) {
            session.reference = { ...session.reference, name: state.sessionName };
            await context.workspaceState.update(SESSION_KEY, session.reference);
        }
        return { preset: structuredClone(model.findPreset(getPresets(), presetId)) };
    }

    async function agentRenamePreset(options) {
        if (!options || typeof options !== 'object' || Array.isArray(options) ||
            Object.keys(options).some((key) => !['presetId', 'name'].includes(key)) ||
            typeof options.presetId !== 'string' || !options.presetId ||
            typeof options.name !== 'string' || !options.name.trim()) {
            throw new AgentApiError('INVALID_ARGUMENT', 'presetId and a non-empty preset name are required.');
        }
        const preset = model.findPreset(getPresets(), options.presetId);
        if (!preset) throw new AgentApiError('NOT_FOUND', 'That preset no longer exists.');
        if (model.BUILT_IN_PRESETS.includes(preset)) {
            throw new AgentApiError('PRESET_READ_ONLY', 'Starter presets cannot be renamed.');
        }
        const renamed = model.renamePreset(getPresets(), preset.id, options.name);
        const renamedPreset = renamed.find((candidate) => candidate.name === options.name.trim());
        await setUsage(model.moveUsage(getUsage(), preset.id, renamedPreset.id));
        await setPresets(renamed);
        return { preset: structuredClone(renamedPreset) };
    }

    async function agentDeletePreset(options) {
        if (!options || typeof options !== 'object' || Array.isArray(options) ||
            Object.keys(options).some((key) => key !== 'presetId') ||
            typeof options.presetId !== 'string' || !options.presetId) {
            throw new AgentApiError('INVALID_ARGUMENT', 'presetId is required.');
        }
        const preset = model.findPreset(getPresets(), options.presetId);
        if (!preset) throw new AgentApiError('NOT_FOUND', 'That preset no longer exists.');
        if (model.BUILT_IN_PRESETS.includes(preset)) {
            throw new AgentApiError('PRESET_READ_ONLY', 'Starter presets cannot be deleted.');
        }
        await setUsage(model.moveUsage(getUsage(), preset.id, null));
        await setPresets(model.removePreset(getPresets(), preset.id));
        return { deleted: true, presetId: preset.id };
    }

    async function agentWaitFor(options = {}) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Wait options must be an object.');
        }
        if (Object.keys(options).some((key) => !['targetIds', 'targets', 'status', 'timeoutMs'].includes(key))) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Wait options contain unsupported fields.');
        }
        const targetIds = options.targetIds ?? options.targets;
        if (targetIds !== undefined &&
            (!Array.isArray(targetIds) || targetIds.length === 0 || targetIds.some((targetId) => typeof targetId !== 'string'))) {
            throw new AgentApiError('INVALID_ARGUMENT', 'targets must be an array of target IDs.');
        }
        const status = options.status ?? 'ready';
        const allowedStatuses = new Set(['starting', 'restarting', 'ready', 'rebuilding', 'failed', 'stopped']);
        if (typeof status !== 'string' || !allowedStatuses.has(status)) {
            throw new AgentApiError('INVALID_ARGUMENT', 'Unsupported target status.');
        }
        const timeoutMs = options.timeoutMs ?? 30_000;
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
            throw new AgentApiError('INVALID_ARGUMENT', 'timeoutMs must be between 1 and 120000.');
        }
        const session = requireRunningSession();
        const ids = targetIds ? [...new Set(targetIds)] : null;
        const check = () => {
            const targets = state.snapshot?.targets ?? [];
            if (ids && state.snapshot && ids.some((targetId) => targets.some((target) => target.id === targetId) === false)) {
                throw new AgentApiError('NOT_FOUND', 'A requested target does not exist in the launcher session.');
            }
            const selected = ids ? ids.map((targetId) => targets.find((target) => target.id === targetId)) : targets;
            const failed = selected.filter((target) => target?.status === 'failed');
            if (failed.length > 0 && status !== 'failed') {
                throw new AgentApiError('TARGET_FAILED', `${failed.map((target) => target.label || target.id).join(', ')} failed before reaching "${status}".`, { retryable: true });
            }
            return selected.length > 0 && selected.every((target) => target?.status === status)
                ? selected
                : null;
        };
        const ready = check();
        if (ready) return { targets: structuredClone(ready) };

        return new Promise((resolve, reject) => {
            let settled = false;
            let dispose = () => {};
            const timer = setTimeout(() => {
                finish(new AgentApiError('TIMEOUT', `Timed out waiting for target status "${status}".`, { retryable: true }));
            }, timeoutMs);
            const finish = (error, targets) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                dispose();
                if (error) reject(error);
                else resolve({ targets: structuredClone(targets) });
            };
            const onState = () => {
                try {
                    const matched = check();
                    if (matched) finish(null, matched);
                } catch (error) {
                    finish(error);
                }
            };
            dispose = session.client.onState(onState);
            if (settled) dispose();
        });
    }

    const agentApi = createAgentApi({
        getRevision: () => {
            getAgentState();
            return agentRevision;
        },
        getState: () => structuredClone(getAgentState()),
        getChoices: () => structuredClone(activeSession?.client.session?.choices ?? null),
        getPresets: () => structuredClone([...getPresets(), ...model.BUILT_IN_PRESETS]),
        getLogs: (options) => {
            if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
                throw new AgentApiError('INVALID_ARGUMENT', 'Log options must be an object.');
            }
            if (options && Object.keys(options).some((key) => !['since', 'limit', 'targetId'].includes(key))) {
                throw new AgentApiError('INVALID_ARGUMENT', 'Log options contain unsupported fields.');
            }
            return logs.read(options);
        },
        launch: agentLaunch,
        target: agentTarget,
        restartAll: () => requireRunningSession().client.request('command.session.restart-all'),
        stop: () => requireSession().client.request('command.session.shutdown', {
            cause: 'quit',
            reason: 'Stopped by agent through VS Code',
        }),
        addBackend: agentAddBackend,
        savePreset: agentSavePreset,
        renamePreset: agentRenamePreset,
        deletePreset: agentDeletePreset,
        waitFor: agentWaitFor,
        getControlPolicy: () => vscode.workspace.getConfiguration('ccPortalLauncher').get('agent.control', 'ask'),
        approve: async (operation) => {
            const labels = {
                launch: 'launch portal processes',
                target: 'control a portal target',
                restartAll: 'restart all portal targets',
                stop: 'stop the launcher session',
                addBackend: 'add a backend module',
                savePreset: 'save a launcher preset',
                renamePreset: 'rename a launcher preset',
                deletePreset: 'delete a launcher preset',
            };
            const choice = await vscode.window.showWarningMessage(
                `Allow an agent to ${labels[operation] ?? 'change the launcher session'}?`,
                { modal: true },
                'Allow Once',
            );
            return choice === 'Allow Once';
        },
    });

    const agentCommands = Object.fromEntries(
        Object.entries(agentApi)
            .filter(([name]) => name !== 'version')
            .map(([name, handler]) => [`agent.${name}`, handler]),
    );
    try {
        await registerAgentMcpProvider(context, agentApi, clientInfo, output);
    } catch (error) {
        output.error(`Could not register the Portal Launcher MCP server: ${error?.message || String(error)}`);
    }

    async function handleWebviewMessage(message) {
        if (message?.type === 'ready') {
            render();
        } else if (message?.type === 'command' && WEBVIEW_COMMANDS.has(message.command)) {
            await commands[message.command]();
        } else if (message?.type === 'target' && typeof message.targetId === 'string') {
            await targetCommand(message.targetId, message.action);
        } else if (
            message?.type === 'setting' &&
            message.key === 'presets.displayMode' &&
            ['compact', 'full'].includes(message.value)
        ) {
            await vscode.workspace.getConfiguration('ccPortalLauncher').update(
                message.key,
                message.value,
                vscode.ConfigurationTarget.Global,
            );
        } else if (message?.type === 'preset' && typeof message.presetId === 'string') {
            if (['launch', 'edit', 'delete'].includes(message.action)) {
                await contextCommands[`preset.${message.action}`]({ presetId: message.presetId });
            }
        }
    }

    context.subscriptions.push(
        output,
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(PRESET_DISPLAY_SETTING)) render();
        }),
        vscode.window.registerWebviewViewProvider(VIEW_ID, {
            resolveWebviewView(view) {
                webviewView = view;
                const webviewRoot = vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview');
                view.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
                view.webview.html = dashboardHtml(view.webview, webviewRoot);
                view.webview.onDidReceiveMessage((message) =>
                    handleWebviewMessage(message).catch((error) => showError(error)),
                );
                view.onDidChangeVisibility(render);
                view.onDidDispose(() => {
                    if (renderTimer) clearTimeout(renderTimer);
                    renderTimer = undefined;
                    if (webviewView === view) webviewView = undefined;
                });
            },
        }),
        {
            dispose() {
                void shutdownActiveSession('VS Code extension disposed').catch(showError);
            },
        },
    );
    for (const [name, handler] of Object.entries({ ...commands, ...contextCommands, ...agentCommands, ...createStashCommands(output) })) {
        register(context, `ccPortalLauncher.${name}`, handler);
    }
    await setSessionContext('idle');
    if (context.workspaceState.get(SESSION_KEY)) {
        try {
            await commands.reconnect();
        } catch (error) {
            output.error(`Could not reconnect to the launcher: ${error?.message || String(error)}`);
        }
    }

    // Read-only view of controller state for the integration tests (vscode.extensions.getExtension().exports).
    return {
        agentApi,
        get phase() {
            return state.phase;
        },
        get snapshot() {
            return state.snapshot;
        },
        get dashboard() {
            return dashboardView();
        },
    };
}

export async function deactivate() {
    await shutdownActiveSession('VS Code extension deactivated');
}

function dashboardHtml(webview, root) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const asset = (file) => webview.asWebviewUri(vscode.Uri.joinPath(root, file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset('codicon.css')}">
<link rel="stylesheet" href="${asset('dashboard.css')}">
<title>Care Continuity App Launcher</title>
</head>
<body>
<div class="brand"><img src="${asset('logo.svg')}" alt="Care Continuity" width="32" height="32"></div>
<main id="app" aria-label="Care Continuity App Launcher" aria-live="polite"></main>
<script nonce="${nonce}" src="${asset('dashboard.js')}"></script>
</body>
</html>`;
}

async function registerAgentMcpProvider(context, agentApi, clientInfo, output) {
    if (
        typeof vscode.lm?.registerMcpServerDefinitionProvider !== 'function' ||
        typeof vscode.McpStdioServerDefinition !== 'function' ||
        typeof vscode.EventEmitter !== 'function'
    ) return;

    const ipc = await createAgentIpcServer(agentApi);
    const definitionsChanged = new vscode.EventEmitter();
    try {
        const provider = vscode.lm.registerMcpServerDefinitionProvider('ccPortalLauncher', {
            onDidChangeMcpServerDefinitions: definitionsChanged.event,
            provideMcpServerDefinitions: async () => [
                new vscode.McpStdioServerDefinition(
                    'CareContinuity Portal Launcher',
                    process.execPath,
                    [path.join(context.extensionUri.fsPath, 'dist', 'mcp-bridge.mjs')],
                    {
                        CC_PORTAL_AGENT_ENDPOINT: ipc.endpoint,
                        CC_PORTAL_AGENT_TOKEN: ipc.token,
                    },
                ),
            ],
        });
        context.subscriptions.push(provider, definitionsChanged, {
            dispose() {
                void ipc.close().catch((error) =>
                    output.error(`Could not close the Portal Launcher MCP endpoint: ${error?.message || String(error)}`),
                );
            },
        });
    } catch (error) {
        definitionsChanged.dispose();
        await ipc.close();
        throw error;
    }
}

function resolveHostPath(context, hostUri) {
    // Development-only escape hatch so the Extension Development Host can drive dev/mock-launcher-host.mjs.
    const override = process.env.CC_PORTAL_LAUNCHER_HOST;
    if (override && context.extensionMode === vscode.ExtensionMode.Development) return path.resolve(override);
    return hostUri.fsPath;
}

function isMissingLauncherPackage(error) {
    return /Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package ['"]/.test(error?.message ?? '');
}

async function readYarnProject(projectUri) {
    try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(projectUri, 'package.json'));
        const manifest = JSON.parse(Buffer.from(bytes).toString('utf8'));
        return typeof manifest?.packageManager === 'string' && manifest.packageManager.startsWith('yarn@')
            ? manifest
            : null;
    } catch (error) {
        if (error?.code === 'FileNotFound') return null;
        throw error;
    }
}

async function findLauncherHost() {
    for (const folder of vscode.workspace.workspaceFolders || []) {
        const candidates = [
            vscode.Uri.joinPath(folder.uri, 'Portals', 'scripts', 'portal-launcher-host.mjs'),
            vscode.Uri.joinPath(folder.uri, 'scripts', 'portal-launcher-host.mjs'),
        ];
        for (const hostUri of candidates) {
            try {
                await vscode.workspace.fs.stat(hostUri);
                return hostUri;
            } catch (error) {
                if (error?.code !== 'FileNotFound') throw error;
            }
        }
    }
    return null;
}

async function collectSelection(session, seed, { editing = false, relaunch = false } = {}) {
    const choices = session?.choices || {};
    const draft = structuredClone(seed || {});
    const fullStack = () => String(draft.stackMode).startsWith('fullstack-');
    const steps = [
        {
            title: 'Portals',
            many: true,
            choices: () => choices.portals || [],
            get: () => draft.portals || [],
            set: (value) => (draft.portals = value),
        },
        {
            title: 'Environment',
            choices: () => choices.stackModes || [],
            get: () => draft.stackMode,
            set: (value) => {
                draft.stackMode = value;
                if (!stackModeSupportsVisualStudio(choices.stackModes, value)) {
                    draft.backendRunMode = 'background';
                    draft.visualStudioModules = [];
                }
            },
        },
        {
            title: 'Backend execution',
            when: fullStack,
            choices: () =>
                (choices.backendRunModes || []).filter(
                    (choice) =>
                        !choice.disabled &&
                        (choice.value === 'background' || stackModeSupportsVisualStudio(choices.stackModes, draft.stackMode)),
                ),
            get: () => draft.backendRunMode,
            set: (value) => (draft.backendRunMode = value),
        },
        {
            title: 'Backend modules',
            many: true,
            allowEmpty: true,
            when: fullStack,
            choices: () => choices.backendModules || [],
            get: () => draft.backendModules || [],
            set: (value) => (draft.backendModules = value),
        },
        {
            title: 'Visual Studio modules',
            many: true,
            allowEmpty: true,
            when: () => fullStack() && draft.backendRunMode === 'mixed',
            choices: () => (choices.backendModules || []).filter((choice) => draft.backendModules?.includes(choice.value)),
            get: () => draft.visualStudioModules || [],
            set: (value) => (draft.visualStudioModules = value),
        },
        {
            title: 'Backend hot reload',
            many: true,
            allowEmpty: true,
            when: () => fullStack() && draft.backendRunMode !== 'vs',
            choices: () =>
                (choices.backendModules || []).filter(
                    (choice) =>
                        draft.backendModules?.includes(choice.value) &&
                        !(draft.backendRunMode === 'mixed' && draft.visualStudioModules?.includes(choice.value)),
                ),
            get: () => draft.backendWatchModules || [],
            set: (value) => (draft.backendWatchModules = value),
        },
        {
            title: 'Build mode',
            choices: () => [
                { label: 'Dev Server', icon: 'flame', value: 'dev' },
                { label: 'Build + Preview', icon: 'package', value: 'preview' },
            ],
            get: () => draft.buildMode,
            set: (value) => (draft.buildMode = value),
        },
        {
            title: 'Existing servers',
            choices: () => choices.existingServerModes || [],
            get: () => draft.existingServerMode,
            set: (value) => (draft.existingServerMode = value),
        },
        {
            title: 'Browser',
            choices: () => [
                { label: 'Open selected portals when ready', icon: 'globe', value: true },
                { label: 'Do not open portals', icon: 'eye-closed', value: false },
            ],
            get: () => draft.autoOpen,
            set: (value) => (draft.autoOpen = value),
        },
        {
            title: 'Finish',
            choices: () => relaunch
                ? [
                    { label: 'Apply and relaunch', icon: 'refresh', value: 'launch' },
                    { label: 'Save as preset only', icon: 'bookmark', value: 'save' },
                    { label: 'Save as preset and relaunch', icon: 'save', value: 'save-launch' },
                ]
                : editing
                ? [
                    { label: 'Save preset', icon: 'save', value: 'save' },
                    { label: 'Save preset and launch', icon: 'rocket', value: 'save-launch' },
                ]
                : [
                    { label: 'Launch', icon: 'rocket', value: 'launch' },
                    { label: 'Save as preset and launch', icon: 'save', value: 'save-launch' },
                    { label: 'Save as preset only', icon: 'bookmark', value: 'save' },
                ],
            get: () => editing ? 'save' : 'launch',
            set: (value) => (draft.finish = value),
        },
    ];

    const history = [];
    let index = 0;
    while (index < steps.length) {
        const step = steps[index];
        if (step.when && !step.when()) {
            index += 1;
            continue;
        }
        const active = steps.filter((candidate) => !candidate.when || candidate.when());
        const result = await quickStep({
            title: `${relaunch ? 'Edit session configuration' : 'Configure launch'} · ${step.title}`,
            step: active.indexOf(step) + 1,
            totalSteps: active.length,
            choices: step.choices(),
            many: step.many,
            allowEmpty: step.allowEmpty,
            selected: step.get(),
            canGoBack: history.length > 0,
        });
        if (result.kind === 'cancel') return null;
        if (result.kind === 'back') {
            index = history.pop();
            continue;
        }
        step.set(result.value);
        history.push(index);
        index += 1;
    }

    const { finish, ...selection } = draft;
    if (!fullStack()) {
        selection.backendModules = [];
        selection.visualStudioModules = [];
        selection.backendWatchModules = [];
    } else if (selection.backendRunMode === 'vs') {
        selection.visualStudioModules = [...selection.backendModules];
        selection.backendWatchModules = [];
    } else if (selection.backendRunMode !== 'mixed') {
        selection.visualStudioModules = [];
    }
    return { selection, launch: finish !== 'save', save: finish !== 'launch' };
}

function quickStep({ title, step, totalSteps, choices, many, allowEmpty, selected, canGoBack }) {
    return new Promise((resolve) => {
        const picker = vscode.window.createQuickPick();
        const items = quickPickItems(choices);
        const selectable = items.filter((item) => item.kind !== vscode.QuickPickItemKind.Separator);
        let settled = false;
        const done = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
            picker.dispose();
        };

        picker.title = title;
        picker.step = step;
        picker.totalSteps = totalSteps;
        picker.placeholder = many ? 'Type to filter · Space to toggle · Enter to continue' : 'Type to filter · Enter to continue';
        picker.canSelectMany = Boolean(many);
        picker.matchOnDescription = true;
        picker.ignoreFocusOut = true;
        picker.buttons = canGoBack ? [vscode.QuickInputButtons.Back] : [];
        picker.items = items;
        if (many) {
            const values = new Set(selected);
            picker.selectedItems = selectable.filter((item) => values.has(item.value));
        } else {
            const active = selectable.find((item) => item.value === selected);
            if (active) picker.activeItems = [active];
        }

        picker.onDidTriggerButton((button) => {
            if (button === vscode.QuickInputButtons.Back) done({ kind: 'back' });
        });
        picker.onDidAccept(() => {
            if (many) {
                const values = picker.selectedItems.map((item) => item.value);
                if (!allowEmpty && values.length === 0) {
                    picker.placeholder = 'Select at least one item to continue';
                    return;
                }
                done({ kind: 'value', value: values });
                return;
            }
            const item = picker.selectedItems[0] ?? picker.activeItems[0];
            if (item) done({ kind: 'value', value: item.value });
        });
        picker.onDidHide(() => done({ kind: 'cancel' }));
        picker.show();
    });
}

async function pickSimple(title, placeHolder, choices) {
    const picked = await vscode.window.showQuickPick(quickPickItems(choices), { title, placeHolder, matchOnDescription: true });
    return picked?.value;
}

function quickPickItems(choices) {
    return model
        .choiceEntries(choices)
        .map((entry) => (entry.separator ? { kind: vscode.QuickPickItemKind.Separator, label: entry.label } : entry));
}

async function promptPresetName(value = '', title = 'Save as preset') {
    const name = await vscode.window.showInputBox({
        title,
        prompt: 'A preset with the same name is replaced.',
        value,
        validateInput: (input) => (input.trim() ? undefined : 'Enter a preset name.'),
    });
    return name === undefined ? undefined : name.trim();
}

function requireSession() {
    if (!activeSession?.launched) {
        throw new AgentApiError('SESSION_NOT_RUNNING', 'No launcher session is running.');
    }
    return activeSession;
}

function requireRunningSession() {
    const session = requireSession();
    if (session.client.lastSnapshot?.isShuttingDown) {
        throw new AgentApiError('SESSION_STOPPING', 'The launcher session is stopping.');
    }
    return session;
}

function register(context, command, handler) {
    context.subscriptions.push(
        vscode.commands.registerCommand(command, async (...args) => {
            try {
                return await handler(...args);
            } catch (error) {
                showError(error);
                return undefined;
            }
        }),
    );
}

function showError(error) {
    void vscode.window.showErrorMessage(error?.message || String(error));
}

function writeLog(output, entry) {
    const label = entry?.targetLabel || entry?.targetId || 'Launcher';
    output.info(`[${label}] ${entry?.line || ''}`);
}

function releaseSession(session) {
    for (const dispose of session.disposables) dispose();
    session.disposables = [];
    if (activeSession === session) activeSession = undefined;
}

async function shutdownActiveSession(reason) {
    const session = activeSession;
    if (!session) return;
    if (session.reference) {
        releaseSession(session);
        session.client.close();
        return;
    }
    if (session.launched) {
        try {
            await Promise.race([
                session.client.shutdown('quit', reason),
                new Promise((resolve) => setTimeout(resolve, 5000)),
            ]);
        } catch {
            session.client.close();
        }
    } else {
        session.client.close();
    }
}

function setSessionContext(value) {
    return vscode.commands.executeCommand('setContext', 'ccPortalLauncher.session', value);
}
