# Portal Launcher for VS Code

A VS Code sidebar for the CareContinuity Portals launcher. It starts the
launcher host in your `carecontinuity.app` workspace and shows every portal and
backend as a card with live status and the actions that state allows.

## Features

- **Dashboard.** Frontend and backend cards with progress indicators, ports,
  hot-reload tags, inline failure reasons, and Start, Stop, Restart, Open, and
  Show Logs actions, also available from each card's context menu.
- **Starter presets.** All portals or the core portals against the dev API, or
  all portals against a local API, matching `yarn start:all-dev-api`,
  `yarn start:core-dev-api`, and `yarn start:all`.
- **Your presets.** Save a running session or a new configuration as a preset
  for the workspace, then launch, edit, rename, or delete it.
- **Last used.** Named configurations keep their nickname; unnamed launches show
  a summary using the host's portal and stack labels. The name and details survive
  an extension restart. Older history without a stored name gains one on its next launch.
- **Preset settings.** Open the single gear in the extension's title bar to edit or delete custom
  presets and choose Compact or Full display. Compact uses rocket launch
  actions with descriptions on nickname hover; Full includes descriptions and
  a labeled Launch action. Edit launch cards through their right-click menus.
  The display preference is stored in the VS Code user setting
  `ccPortalLauncher.presets.displayMode` (default: `full`). Editing defaults to
  saving without launching; editing a starter saves a custom copy.
- **Reset to defaults.** In Preset settings, confirm Reset to defaults to clear
  this workspace's custom presets and launch history, restore the default display
  preference, and return to first-run helper text with search and filters cleared. Available
  only while idle; application launcher configuration and other workspaces' presets
  are unchanged. The display preference is a user setting shared across workspaces.
- **Configure.** A step-by-step Quick Pick with Back navigation.
- **Session configuration.** The edit icon in a running session opens its current
  configuration. Apply changes with a confirmed stop-and-relaunch, or save a
  preset without stopping the session. Cancelling leaves the session running.
- **Add backend.** Add a module to a running session in the background, with
  hot reload, or in Visual Studio.
- **Reload recovery.** With an updated application launcher host, running sessions
  survive **Developer: Reload Window** and closing VS Code. Opening the dashboard
  reconnects to the same host and restores its current configuration, live target
  status, controls, and up to 500 recent log entries without relaunching processes.
  Use **Stop All** to end the session before closing VS Code if you do not want
  it to keep running. The connection reference is workspace-specific; its key is
  held in VS Code SecretStorage.
- **Disconnected sessions.** If recovery fails, the dashboard offers **Reconnect**
  instead of treating the session as stopped or launching duplicates. **Forget
  session** removes only the connection reference after confirmation; it does
  not stop surviving processes. Stop those separately before launching again.
  Sessions started before this feature was installed cannot be reattached.
- **Stash from Source Control.** Right-click one or more changed files and choose
  **Stash Changes** to stash just those files, or **Stash Changes As…** to edit
  the name first. See [Stashing files](#stashing-files).
- The Activity Bar badge counts failed targets, and logs go to the
  **CareContinuity Portal Launcher** output channel.

The extension activates when its view, a command, or its MCP provider is
requested; it starts no launcher processes until you launch and requires a
trusted workspace.
Older application hosts without the optional `persistentSession` capability keep
the original shutdown-on-deactivation behavior. The host and extension changes
must both be installed for reload recovery; this does not recover sessions after
a computer restart or a launcher-host crash.

## Stashing files

The stash entries appear in the Source Control file menu of any Git repository;
they do not need a launcher session. Selected files are stashed with their
staged, unstaged, and untracked changes, and everything else is left as it was,
including other staged files.

The automatic name lists the files, grouping those that share a name, and Git
puts the branch in front: `On main: Field.{js,scss,test.js}, fieldMappings.js`.
Restore with VS Code's **Source Control > … > Stash > Pop Stash**. A pop brings
the changes back, though a file that was staged may return unstaged. Unsaved
editors are saved first, after you confirm. Files with merge conflicts cannot be
stashed.

## Agent control

The extension exposes a versioned `agentApi` from its VS Code extension exports
and equivalent hidden `ccPortalLauncher.agent.*` commands. It also registers
**CareContinuity Portal Launcher** as an MCP server for Copilot sessions connected
to this VS Code window. The MCP tools can read state, host choices, presets, and
recent logs; launch saved configurations or validated selections; wait for target
statuses; control targets; restart or stop a session; and add a backend module.
Agents can also save, rename, and delete custom presets; built-in starter presets
remain read-only.

Agent mutations follow `ccPortalLauncher.agent.control`:

- `ask` (default) requires an explicit **Allow Once** confirmation for each
  mutation.
- `allow` enables mutations without an extra confirmation.
- `off` disables mutations; read-only tools remain available.

Selections are checked against choices supplied by the launcher host. The agent
API does not accept arbitrary commands or paths. Returned log entries have ANSI
and control characters removed and are marked as untrusted process output.
The extension's MCP registration depends on the connected VS Code extension
host; it is not a standalone Copilot CLI server.

Agent API v1 returns `{ ok: true, data, revision }` or
`{ ok: false, error: { code, message, retryable }, revision }`. The revision
tracks launcher state, not log position. For `portals_logs`, pass the last
entry's `cursor` as `since` to page through results. The top-level log
`data.cursor` is the newest global cursor, even when a filter or limit applies.
`data.dropped` counts entries evicted since the requested cursor.

### First launch on a fresh checkout

If the launcher is missing Yarn dependencies when you configure or launch
portals, choose **Install Dependencies**. VS Code runs `corepack yarn install`
from the application's `Portals` folder in an integrated terminal and resumes
your action after the install succeeds. If setup fails, check the terminal and
the application's Portals README for Node.js, Corepack, and registry setup.

### Shadow DB Setup

With a launcher host advertising `setup.check`, missing Shadow DB prerequisites
are detected before targets start. Choose **Open Setup** to run the launcher's
existing setup flow in an integrated terminal. Installation still requires your
confirmation there; package licenses and administrator prompts are not bypassed.
After successful setup, the host refreshes its environment and rechecks the tools
before the requested launch continues. Cancelling leaves targets unstarted.
If setup fails or requires a restart, resolve it in the terminal and launch again.
Older hosts retain their existing launch behavior.

## Installing

Download `cc-portal-launcher-vscode.vsix` from a `vscode-v*` release on the
[releases page](https://github.com/cc-dayers/portal-tools/releases), then run
`code --install-extension cc-portal-launcher-vscode.vsix`.

Open the `carecontinuity.app` repository, its `Portals` folder, or
`Portals/Portals.code-workspace`. The extension finds the launcher host from
either a repository root or a Portals root in a multi-root workspace.
In WSL, install the extension in **WSL** (not only locally on Windows); the
workspace extension runs the launcher and Node.js inside the WSL host.

### Updating

Run **Portal Launcher: Check for Updates** from the Command Palette, or choose
**Check for Updates** in the dashboard title bar's **...** menu. The extension
checks the public GitHub releases for the highest stable `vscode-v*` version,
ignoring TUI releases, drafts, and prereleases. It never downgrades your installation.
Confirm **Install Update** to download the official VSIX and hand it to VS Code's
native extension installer. Downloads are size-checked and their GitHub SHA-256
digest is verified when supplied. Network, rate-limit, download, and installation
errors are shown explicitly; details are also written to the launcher output channel.
No GitHub login or token is needed for this public repository.

Checking is manual: no background polling, automatic installation, or forced
window reload is performed. If VS Code requests a reload, finish your launcher
session first, because a reload stops it. An older installation must be updated
manually once to a release containing this command.

VS Code's [standard automatic updates](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_extension-auto-update)
use the Visual Studio Marketplace, not GitHub releases, and VSIX installations
have auto-update disabled by default. Publishing this same extension identity
(`cc-dayers.cc-portal-launcher-vscode`) to the Marketplace would enable that
preferred flow; users would then install it from the Marketplace and enable
auto-update there. This repository currently distributes GitHub VSIX releases
only; the update command does not change VS Code's global update settings.

## Developing

Open the `portal-tools` repository in VS Code. `.vscode/launch.json` has two
configurations, and both build the extension first:

- **Portal Launcher extension (mock host)** uses the mock host, so no real
  processes start.
- **Portal Launcher extension (real launcher)** opens a sibling
  `carecontinuity.app` checkout and uses its real launcher.

If the debugger cannot attach, use **Run Without Debugging** (`Ctrl+F5`).

From `packages/vscode`:

```powershell
corepack yarn build              # development bundle in dist/
corepack yarn test:integration   # build, then run the tests in VS Code Insiders
corepack yarn package            # production .vsix
```

The repository's `corepack yarn test` includes the view model and agent
contract tests. [The MCP tests](test/mcp-bridge.test.mjs) launch a local
stdio bridge, validate example requests against its advertised schemas, and
route them through IPC to the versioned API without starting portal processes.
When adding a tool, add a matching v1 example and test its controller behavior
in [the extension tests](test/extension.test.mjs).
Integration tests use `@vscode/test-cli` with the mock host as the workspace's
launcher. They run in a downloaded VS Code Insiders, because command-line test
runs cannot share a running VS Code Stable instance.
