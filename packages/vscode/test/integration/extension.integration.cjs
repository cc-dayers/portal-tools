const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const vscode = require('vscode');
const path = require('node:path');

const EXTENSION_ID = 'cc-dayers.cc-portal-launcher-vscode';

async function waitFor(predicate, description, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`Timed out waiting for ${description}.`);
}

describe('Portal Launcher extension', () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);

    it('stays inactive until the dashboard is opened', () => {
        assert.ok(extension, `${EXTENSION_ID} should be installed in the test instance`);
        assert.equal(extension.isActive, false);
    });

    it('activates idle when the dashboard view is focused', async () => {
        await vscode.commands.executeCommand('ccPortalLauncher.dashboard.focus');
        await waitFor(() => extension.isActive, 'extension activation');
        assert.equal(extension.exports.phase, 'idle');
        assert.equal(extension.exports.snapshot, null);
    });

    it('registers the update action and has access to the native VSIX installer', async () => {
        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes('ccPortalLauncher.checkForUpdates'));
        assert.ok(commands.includes('workbench.extensions.installExtension'));
        assert.ok(extension.packageJSON.contributes.commands.some(
            (command) => command.command === 'ccPortalLauncher.checkForUpdates',
        ));
        assert.equal(extension.exports.phase, 'idle');
        assert.equal(extension.exports.snapshot, null);
    });

    it('exposes the versioned read-only agent API and hidden agent commands', async () => {
        const state = await extension.exports.agentApi.getState();
        assert.equal(extension.exports.agentApi.version, 1);
        assert.equal(state.ok, true);
        assert.equal(state.data.phase, 'idle');
        assert.equal(state.data.running, false);
        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes('ccPortalLauncher.agent.getState'));
        assert.ok(commands.includes('ccPortalLauncher.agent.launch'));
    });

    it('contributes the connected-editor MCP provider API', async () => {
        assert.equal(typeof vscode.lm?.registerMcpServerDefinitionProvider, 'function');
        assert.equal(typeof vscode.McpStdioServerDefinition, 'function');
        assert.deepEqual(extension.packageJSON.contributes.mcpServerDefinitionProviders, [{
            id: 'ccPortalLauncher',
            label: 'CareContinuity Portal Launcher',
        }]);
    });

    it('reads compact/full display from VS Code user settings without launching', async () => {
        await vscode.commands.executeCommand('ccPortalLauncher.showSettings');
        assert.equal(extension.exports.phase, 'idle');
        assert.equal(extension.exports.snapshot, null);
        const config = vscode.workspace.getConfiguration('ccPortalLauncher');
        const previous = config.inspect('presets.displayMode').globalValue;
        try {
            await config.update('presets.displayMode', 'compact', vscode.ConfigurationTarget.Global);
            assert.equal(extension.exports.dashboard.presetDisplay, 'compact');
            assert.equal(extension.exports.phase, 'idle');
            await config.update('presets.displayMode', 'full', vscode.ConfigurationTarget.Global);
            assert.equal(extension.exports.dashboard.presetDisplay, 'full');
        } finally {
            await config.update('presets.displayMode', previous, vscode.ConfigurationTarget.Global);
        }
    });

    it('runs host-provided setup in a real terminal task and observes process completion', async () => {
        const { runSetupTask } = require(path.join(extension.extensionPath, extension.packageJSON.main));
        const terminal = { command: 'node', args: ['-e', 'console.log("Mock setup complete")'], cwd: extension.extensionPath };
        assert.equal(await runSetupTask(terminal), true);
        assert.equal(await runSetupTask({ ...terminal, args: ['-e', 'process.exit(1)'] }), false);
        assert.equal(extension.exports.phase, 'idle');
        assert.equal(extension.exports.snapshot, null);
    });

    it('runs a Yarn install in the chosen directory in an integrated terminal', async () => {
        const { runSetupTask } = require(path.join(extension.extensionPath, extension.packageJSON.main));
        const { packageManager } = require(path.join(extension.extensionPath, '../../package.json'));
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'portal dependency setup-'));
        try {
            await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ packageManager }));
            assert.equal(await runSetupTask(
                { command: 'corepack', args: ['yarn', 'install'], cwd },
                { name: 'Install Portal Dependencies', useShell: true },
            ), true);
            await fs.access(path.join(cwd, 'yarn.lock'));
        } finally {
            await fs.rm(cwd, { recursive: true, force: true });
        }
    });

    it('reports the saved launch, readiness, logs and Stop All through the agent API', async () => {
        const agent = extension.exports.agentApi;
        const idle = await agent.getState();
        const before = await agent.getLogs();
        let running;
        await vscode.commands.executeCommand('ccPortalLauncher.launchSaved');
        try {
            assert.equal(extension.exports.phase, 'running');
            const ready = await vscode.commands.executeCommand('ccPortalLauncher.agent.waitFor', { timeoutMs: 10000 });
            assert.equal(ready.ok, true, ready.error?.message);
            assert.ok(ready.revision > idle.revision);
            assert.ok(ready.data.targets.length > 0);
            assert.ok(ready.data.targets.every((target) => target.status === 'ready'));
            running = await agent.getState();
            assert.equal(running.revision, ready.revision);
            assert.deepEqual(running.data.snapshot.targets, ready.data.targets);

            const targetId = ready.data.targets[0].id;
            const logs = await vscode.commands.executeCommand('ccPortalLauncher.agent.getLogs', {
                since: before.data.cursor, targetId,
            });
            assert.equal(logs.ok, true, logs.error?.message);
            assert.ok(logs.data.entries.length > 0);
            assert.ok(logs.data.entries.every((entry) => entry.targetId === targetId && entry.untrusted === true));

            await vscode.commands.executeCommand('ccPortalLauncher.showSettings');
            assert.equal(extension.exports.phase, 'running');
            assert.ok(extension.exports.snapshot.targets.every((target) => target.status === 'ready'));
        } finally {
            await vscode.commands.executeCommand('ccPortalLauncher.stopAll');
        }
        await waitFor(() => extension.exports.phase === 'idle', 'the session to exit');
        assert.equal(extension.exports.snapshot, null);
        const stopped = await agent.getState();
        assert.ok(stopped.revision > running.revision);
        assert.equal(stopped.data.running, false);
        assert.equal(stopped.data.connected, false);
        assert.equal(stopped.data.snapshot, null);
        const waiting = await agent.waitFor();
        assert.equal(waiting.error.code, 'SESSION_NOT_RUNNING');
    });

    it('stashes only the selected files through the built-in Git extension', async () => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portal-stash-')));
        const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
        try {
            git('init', '-q', '-b', 'feature/demo');
            git('config', 'user.name', 'Test');
            git('config', 'user.email', 'test@example.invalid');
            await fs.writeFile(path.join(root, 'Field.js'), 'one\n');
            await fs.writeFile(path.join(root, 'other.js'), 'one\n');
            git('add', '.');
            git('commit', '-qm', 'initial');
            await fs.writeFile(path.join(root, 'Field.js'), 'two\n');
            await fs.writeFile(path.join(root, 'Field.test.js'), 'new\n');
            await fs.writeFile(path.join(root, 'other.js'), 'two\n');
            git('add', 'other.js');

            const api = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
            assert.ok(await api.openRepository(vscode.Uri.file(root)), 'expected Git to open the repository');
            const resource = (file) => ({ resourceUri: vscode.Uri.file(path.join(root, file)) });
            await vscode.commands.executeCommand('ccPortalLauncher.stash.selected', resource('Field.js'), resource('Field.test.js'));

            assert.equal(git('stash', 'list').trim(), 'stash@{0}: On feature/demo: Field.{js,test.js}');
            assert.equal(git('status', '--porcelain').trim(), 'M  other.js');
        } finally {
            // Git in the test instance may still hold the folder for a moment on Windows.
            await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    });

    it('launches a starter preset with every portal the host offers', async () => {
        assert.equal(path.basename(vscode.workspace.workspaceFile.fsPath), 'Portals.code-workspace');
        assert.ok(vscode.workspace.workspaceFolders.length > 1, 'expected a multi-root Portals workspace');
        await vscode.commands.executeCommand('ccPortalLauncher.preset.launch', { presetId: 'builtin-all-dev-api' });
        assert.equal(extension.exports.phase, 'running');

        await waitFor(() => (extension.exports.snapshot?.targets?.length ?? 0) > 0, 'the first state snapshot');
        const portals = extension.exports.snapshot.targets.filter((target) => target.kind !== 'backend');
        assert.ok(portals.length > 1, 'expected every host portal, not a single default');
        assert.ok(extension.exports.snapshot.targets.every((target) => target.kind !== 'backend'));

        await vscode.commands.executeCommand('ccPortalLauncher.stopAll');
        await waitFor(() => extension.exports.phase === 'idle', 'the session to exit');
    });
});
