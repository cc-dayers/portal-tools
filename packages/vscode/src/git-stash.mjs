// Stash exactly the chosen files. No VS Code dependency, so it can be tested against real Git.
//
// `git stash push -- <paths>` alone is not enough: the entry also records everything else that is
// staged, and staged renames and deletions make it fail halfway. So the stash is built from a
// temporary copy of the index, and the real index is only touched once the stash exists.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { copyFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const NAMED_GROUPS = 3;

/**
 * Names a stash after its files. Git already prefixes "On <branch>:", so the branch is left out.
 * For example: `Field.{js,scss,test.js}, fieldMappings.js`.
 */
export function stashName(files) {
    const groups = new Map();
    for (const file of files) {
        const name = path.basename(file);
        const dot = name.indexOf('.', 1);
        let stem = dot < 0 ? name : name.slice(0, dot);
        const extension = dot < 0 ? '' : name.slice(dot + 1);
        // "index.js" on its own says nothing; keep its folder.
        if (stem === 'index' && path.basename(path.dirname(file)) !== '') {
            stem = `${path.basename(path.dirname(file))}/index`;
        }
        const key = extension ? stem : `${stem}\0`;
        const group = groups.get(key) ?? { stem, extensions: new Set(), count: 0 };
        group.extensions.add(extension);
        group.count += 1;
        groups.set(key, group);
    }
    const all = [...groups.values()];
    const names = all.slice(0, NAMED_GROUPS).map(({ stem, extensions }) => {
        const list = [...extensions];
        if (list.length > 1) return `${stem}.{${list.join(',')}}`;
        return list[0] ? `${stem}.${list[0]}` : stem;
    });
    const rest = all.slice(NAMED_GROUPS).reduce((sum, group) => sum + group.count, 0);
    return rest ? `${names.join(', ')} +${rest} more` : names.join(', ');
}

/**
 * Stashes the changes to `files` (absolute paths inside `root`), staged, unstaged and untracked,
 * and leaves every other change as it was. Resolves to the number of changes stashed.
 */
export async function stashFiles({ gitPath = 'git', root, files, message }) {
    const git = (args, options) => run(gitPath, root, args, options);
    if ((await git(['rev-parse', '-q', '--verify', 'HEAD'], { allowFailure: true })).failed) {
        throw new Error('Make a first commit before stashing.');
    }

    const changes = parseStatus((await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout);
    if (changes.some((change) => UNMERGED.has(change.index + change.worktree))) {
        throw new Error('Resolve the merge conflicts before stashing.');
    }

    const wanted = new Set(files.map((file) => pathKey(path.relative(root, file))));
    const selected = [];
    const others = [];
    for (const change of changes) {
        (wanted.has(pathKey(change.path)) ? selected : others).push(change);
    }
    if (selected.length === 0) throw new Error('The selected files have no changes to stash.');
    const recased = selected.find((change) => change.index === 'R' && change.from.toLowerCase() === change.path.toLowerCase());
    if (recased && (await git(['config', '--bool', 'core.ignorecase'], { allowFailure: true })).stdout.trim() === 'true') {
        throw new Error(`Git cannot stash a case-only rename on its own (${recased.from} → ${recased.path}). Use Stash (Include Untracked) instead.`);
    }

    // A rename is one change with two paths; a copy leaves its source alone.
    const paths = selected.flatMap((change) => (change.index === 'R' ? [change.path, change.from] : [change.path]));
    // Gone from the index, so Git cannot match them until they are put back in the temporary one.
    const removed = selected.flatMap((change) => {
        if (change.index === 'D') return [change.path];
        return change.index === 'R' ? [change.from] : [];
    });
    // Anything staged outside the selection would otherwise be recorded in the stash.
    const hidden = others
        .filter((change) => change.index !== '?' && (change.index !== ' ' || change.worktree === 'A'))
        .flatMap((change) => (change.index === 'R' ? [change.path, change.from] : [change.path]));

    const realIndex = path.resolve(root, (await git(['rev-parse', '--git-path', 'index'])).stdout.trim());
    const temporaryIndex = path.join(os.tmpdir(), `cc-portals-stash-${crypto.randomUUID()}.index`);
    const env = { GIT_INDEX_FILE: temporaryIndex };
    const stashHead = async () =>
        (await git(['rev-parse', '-q', '--verify', 'refs/stash'], { allowFailure: true })).stdout.trim();

    try {
        await copyFile(realIndex, temporaryIndex);
        const reset = [...hidden, ...removed];
        if (reset.length) await git(['reset', '-q', 'HEAD', ...FROM_STDIN], { env, input: pathspecs(reset) });

        const before = await stashHead();
        const push = await git(
            ['stash', 'push', '--include-untracked', '--message', message, ...FROM_STDIN],
            { env, input: pathspecs(paths), allowFailure: true },
        );
        // Git exits successfully when it finds nothing to save, so ask whether an entry appeared.
        if ((await stashHead()) === before) {
            throw new Error(push.stderr.trim() || 'Git did not create a stash.');
        }
        if (push.failed) {
            throw new Error(`The stash was saved, but Git could not clean up every file: ${push.stderr.trim()}`);
        }
    } finally {
        await rm(temporaryIndex, { force: true });
    }

    try {
        await git(['reset', '-q', 'HEAD', ...FROM_STDIN], { input: pathspecs(paths) });
    } catch (error) {
        throw new Error(`The stash was saved, but the files could not be unstaged: ${error.message}`);
    }
    return selected.length;
}

const FROM_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];

// Literal and root-relative, so names such as "[id].js" are not read as patterns.
const pathspecs = (paths) => paths.map((file) => `:(top,literal)${file}\0`).join('');

const pathKey = (file) => {
    const normalized = path.normalize(file);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

function parseStatus(output) {
    const fields = output.split('\0');
    const changes = [];
    for (let i = 0; i < fields.length; i += 1) {
        if (!fields[i]) continue;
        const [index, worktree] = fields[i];
        const change = { index, worktree, path: fields[i].slice(3), from: undefined };
        if (/[RC]/.test(index + worktree)) change.from = fields[++i];
        changes.push(change);
    }
    return changes;
}

function run(gitPath, cwd, args, { env, input, allowFailure = false } = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(
            gitPath,
            args,
            { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
            (error, stdout, stderr) => {
                if (error && !allowFailure) reject(new Error(stderr.trim() || error.message));
                else resolve({ stdout, stderr, failed: Boolean(error) });
            },
        );
        // A Git that exits early closes the pipe; its exit status carries the real error.
        child.stdin.on('error', () => {});
        child.stdin.end(input ?? '');
    });
}
