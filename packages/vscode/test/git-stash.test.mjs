import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { stashFiles, stashName } from '../src/git-stash.mjs';

describe('stashName', () => {
    test('groups files that share a name', () => {
        expect(stashName([
            '/repo/a/Field.js', '/repo/a/Field.scss', '/repo/a/Field.test.js', '/repo/b/fieldMappings.js',
        ])).toBe('Field.{js,scss,test.js}, fieldMappings.js');
    });

    test('counts the files it does not name', () => {
        expect(stashName(['a.js', 'b.js', 'c.js', 'd.js', 'd.css'].map((file) => `/repo/${file}`)))
            .toBe('a.js, b.js, c.js +2 more');
    });

    test('keeps the folder of index files, and handles dotfiles and bare names', () => {
        expect(stashName(['/repo/admin/index.js', '/repo/.gitignore', '/repo/Makefile']))
            .toBe('admin/index.js, .gitignore, Makefile');
    });
});

describe('stashFiles', () => {
    let root;
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const write = (file, text) => {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
    };
    const read = (file) => readFileSync(path.join(root, file), 'utf8');
    const status = () => git('status', '--porcelain=v1', '--untracked-files=all').split('\n').filter(Boolean).sort();
    const stashed = () => git('stash', 'show', '--include-untracked', '--name-only', 'stash@{0}')
        .split('\n').filter(Boolean).sort();
    const stash = (...files) => stashFiles({ root, files: files.map((file) => path.join(root, file)), message: 'saved' });

    beforeEach(() => {
        root = mkdtempSync(path.join(os.tmpdir(), 'cc-stash-test-'));
        git('init', '-q', '-b', 'feature/demo');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.invalid');
        git('config', 'core.autocrlf', 'false');
        for (const file of ['edited.js', 'other.js', 'old.js', 'staged-delete.js', 'delete.js', 'sub/[id].js', 'sub/i.js']) {
            write(file, `${file}\n`);
        }
        git('add', '.');
        git('commit', '-qm', 'initial');
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    test('stashes only the chosen files and leaves other staged work alone', async () => {
        write('edited.js', 'changed\n');
        write('new.js', 'new\n');
        write('other.js', 'staged\n');
        write('staged-new.js', 'staged new\n');
        git('add', 'other.js', 'staged-new.js');
        write('other.js', 'staged, then edited\n');
        write('loose.txt', 'untracked\n');

        expect(await stash('edited.js', 'new.js')).toBe(2);

        expect(stashed()).toEqual(['edited.js', 'new.js']);
        expect(git('stash', 'list')).toContain('On feature/demo: saved');
        expect(status()).toEqual(['?? loose.txt', 'A  staged-new.js', 'MM other.js']);
        expect(read('other.js')).toBe('staged, then edited\n');
        expect(read('edited.js')).toBe('edited.js\n');

        git('stash', 'pop', '-q');
        expect(read('edited.js')).toBe('changed\n');
        expect(read('new.js')).toBe('new\n');
    });

    test('handles renames, deletions and additions in every staging state', async () => {
        git('mv', 'old.js', 'renamed.js');
        git('rm', '-q', 'staged-delete.js');
        rmSync(path.join(root, 'delete.js'));
        write('added.js', 'added\n');
        git('add', 'added.js');

        await stash('renamed.js', 'staged-delete.js', 'delete.js', 'added.js');

        expect(status()).toEqual([]);
        expect(existsSync(path.join(root, 'old.js'))).toBe(true);
        expect(existsSync(path.join(root, 'renamed.js'))).toBe(false);
        git('stash', 'pop', '-q');
        expect(read('renamed.js')).toBe('old.js\n');
        expect(read('added.js')).toBe('added\n');
        for (const file of ['old.js', 'staged-delete.js', 'delete.js']) {
            expect(existsSync(path.join(root, file))).toBe(false);
        }
    });

    test('keeps both halves of a partially staged file', async () => {
        write('edited.js', 'staged\n');
        git('add', 'edited.js');
        write('edited.js', 'unstaged\n');

        await stash('edited.js');

        expect(status()).toEqual([]);
        git('stash', 'pop', '-q', '--index');
        expect(git('show', ':edited.js')).toBe('staged\n');
        expect(read('edited.js')).toBe('unstaged\n');
    });

    test('treats brackets in a file name literally', async () => {
        write('sub/[id].js', 'changed\n');
        write('sub/i.js', 'also changed\n');

        await stash('sub/[id].js');

        expect(stashed()).toEqual(['sub/[id].js']);
        expect(status()).toEqual([' M sub/i.js']);
    });

    test('refuses a case-only rename where the file system ignores case', async () => {
        git('config', 'core.ignorecase', 'true');
        git('mv', 'edited.js', 'Edited.js');

        await expect(stash('Edited.js')).rejects.toThrow('case-only rename');
        expect(status()).toEqual(['R  edited.js -> Edited.js']);
        expect(git('stash', 'list')).toBe('');
    });

    test('leaves an unselected case-only rename as it was', async () => {
        git('mv', 'edited.js', 'Edited.js');
        write('other.js', 'changed\n');

        await stash('other.js');
        expect(stashed()).toEqual(['other.js']);
        expect(status()).toEqual(['R  edited.js -> Edited.js']);
    });

    test('refuses conflicts without touching anything', async () => {
        git('checkout', '-qb', 'side');
        write('other.js', 'side\n');
        git('commit', '-qam', 'side');
        git('checkout', '-q', 'feature/demo');
        write('other.js', 'ours\n');
        git('commit', '-qam', 'ours');
        expect(() => git('merge', '-q', 'side')).toThrow();
        write('new.js', 'new\n');

        await expect(stash('new.js')).rejects.toThrow('Resolve the merge conflicts');
        expect(status()).toEqual(['?? new.js', 'UU other.js']);
        expect(git('stash', 'list')).toBe('');
    });

    test('reports a selection with nothing to stash', async () => {
        await expect(stash('edited.js')).rejects.toThrow('no changes to stash');
    });
});
