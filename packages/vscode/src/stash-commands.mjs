// "Stash Changes" entries in the Source Control file menu.
import path from 'node:path';
import * as vscode from 'vscode';

import { stashFiles, stashName } from './git-stash.mjs';

export function createStashCommands(output) {
    // VS Code passes every selected resource as its own argument.
    async function stash(resources, { askForName = false } = {}) {
        const uris = resources.map((resource) => resource?.resourceUri).filter(Boolean);
        if (uris.length === 0) throw new Error('Select changed files in Source Control to stash them.');

        const git = await gitApi();
        const repositories = new Map();
        for (const uri of uris) {
            const repository = git.getRepository(uri);
            if (!repository) throw new Error(`No Git repository was found for ${uri.fsPath}.`);
            const root = repository.rootUri.fsPath;
            const entry = repositories.get(root) ?? { repository, files: [] };
            entry.files.push(uri.fsPath);
            repositories.set(root, entry);
        }

        if (!(await saveOpenEdits(uris))) return;

        let message;
        if (askForName) {
            message = await vscode.window.showInputBox({
                title: 'Stash changes',
                prompt: 'Git adds the branch name in front of this.',
                value: stashName(uris.map((uri) => uri.fsPath)),
                validateInput: (input) => (input.trim() ? undefined : 'Enter a stash name.'),
            });
            if (message === undefined) return;
        }

        for (const [root, { repository, files }] of repositories) {
            const name = message?.trim() ?? stashName(files);
            try {
                const count = await stashFiles({ gitPath: git.git.path, root, files, message: name });
                output.info(`Stashed ${count} change(s) in ${root} as "${name}".`);
                void vscode.window.showInformationMessage(
                    `Stashed ${count === 1 ? '1 change' : `${count} changes`}: ${name}`,
                );
            } finally {
                await repository.status();
            }
        }
    }

    return {
        'stash.selected': (...resources) => stash(resources),
        'stash.selectedAs': (...resources) => stash(resources, { askForName: true }),
    };
}

async function gitApi() {
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('Enable the built-in Git extension to stash changes.');
    const exports = extension.isActive ? extension.exports : await extension.activate();
    return exports.getAPI(1);
}

// Git stashes what is on disk, so unsaved edits would be left behind in the editor.
async function saveOpenEdits(uris) {
    const unsaved = vscode.workspace.textDocuments.filter(
        (document) => document.isDirty && uris.some((uri) => path.relative(uri.fsPath, document.uri.fsPath) === ''),
    );
    if (unsaved.length === 0) return true;
    const choice = await vscode.window.showWarningMessage(
        `Save ${unsaved.map((document) => path.basename(document.uri.fsPath)).join(', ')} before stashing?`,
        { modal: true },
        'Save and Stash',
    );
    if (choice !== 'Save and Stash') return false;
    for (const document of unsaved) {
        if (!(await document.save())) throw new Error(`Could not save ${document.uri.fsPath}. Nothing was stashed.`);
    }
    return true;
}
