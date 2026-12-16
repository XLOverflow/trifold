import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const read = path => readFileSync(path, 'utf8');
const roles = ['A','B'];

export function setup(sync, arm, files, gitEnv) {
  const repo = join(sync, 'repo');
  const git = (...args) => execFileSync('git', args, { cwd: sync, env: gitEnv, stdio: 'pipe' });
  git('init', '-q', repo);
  const roots = arm === 'shared' ? [repo] : roles.map(role => {
    const dir = join(sync, role);
    git('-C', repo, 'worktree', 'add', '-q', '--orphan', '-b', role, dir);
    return dir;
  });
  for (const dir of new Set([repo, ...roots])) {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    git('-C', dir, 'add', '--', ...Object.keys(files));
  }
  return roots;
}

export function snapshot(dir) {
  const files = Object.create(null);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [name, content] of Object.entries(snapshot(path))) files[join(entry.name, name)] = content;
    } else if (entry.isFile()) {
      try { files[entry.name] = read(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    } else files[entry.name] = null;
  }
  return files;
}

export function integrate(sync, initial, final, gitEnv) {
  const files = {};
  let conflicts = 0;
  // Merge saved text, never dereference paths left behind by workers.
  for (const file of Object.keys(initial)) {
    const inputs = [final[0][file], initial[file], final[1][file]];
    const paths = inputs.map((text, i) => {
      const path = join(sync, 'part-' + i);
      writeFileSync(path, text ?? '');
      return path;
    });
    const result = spawnSync('git', ['merge-file', '-p', '-L', 'A', '-L', 'base', '-L', 'B', ...paths],
      { cwd: sync, env: gitEnv, encoding: 'utf8' });
    if (result.error || result.status === null || result.status > 127)
      throw result.error ?? new Error('git merge-file: ' + result.stderr);
    conflicts += result.status;
    files[file] = result.stdout;
  }
  return { conflicts, files };
}

