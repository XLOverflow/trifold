// Each task's harness image takes about 3.7 GB. The harness built it from the task image and builds it again when missing.
// Only that image is ever removed, never while a container uses it. Records, task images and build caches stay.
// node disk.mjs TASK... removes the images of finished tasks.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { read, root } from '../suites.mjs';

const repository = 'ghcr.io/openhands/agent-server', least = 12;
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8',timeout:60_000});
export const free = () => { const s = statfsSync(root); return Math.round(s.bavail*s.bsize/1e8)/10; };

export function release(task) {
  const digest = JSON.parse(read(join(root,'runs/asyncodebench-env',task+'.json'))).image.match(/sha256:([0-9a-f]{64})$/)[1];
  const before = free();
  for (const tag of docker('images','--format','{{.Tag}}',repository).split('\n').filter(t => t.includes('_tag_'+digest.slice(0,40)))) {
    const name = repository+':'+tag, used = docker('ps','-aq','--filter','ancestor='+name).trim();
    // Without --force Docker refuses an image that a container still needs.
    const status = used ? 'in use, kept' : spawnSync('docker',['rmi',name],{stdio:'ignore',timeout:120_000}).status === 0 ? 'removed' : 'refused, kept';
    const line = JSON.stringify({at:new Date().toISOString(),task,image:name,status,freeBeforeGB:before,freeAfterGB:free()});
    appendFileSync(join(root,'runs/disk.jsonl'),line+'\n');
    console.log(line);
  }
}

// Wait for other tasks to finish and release theirs. Stop instead of filling the disk.
export async function room() {
  for (let i = 0; free() < least; i++) {
    assert(i < 60,`Only ${free()} GB free for an hour`);
    if (i === 0) console.log(`waiting: ${free()} GB free, ${least} needed`);
    await sleep(60_000);
  }
}

if (import.meta.main) for (const task of process.argv.slice(2)) release(task);
