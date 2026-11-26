#!/usr/bin/env bun
// Usage: change_encoding.ts [-t|--to <encoding>] <file>...
//        change_encoding.ts <file> <encoding>   (legacy form)
// Converts each file to <encoding> (default utf-8). Originals are backed up
// under /tmp/change_encoding/<absolute path>.

import { $ } from 'bun';
import fs from 'fs/promises';
import path from 'path';

const BACKUP_ROOT = '/tmp/change_encoding';

const exists = (p: string) => fs.stat(p).then(() => true).catch(() => false);

const args = process.argv.slice(2);
let encoding = 'utf-8';
const files: string[] = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '-t' || args[i] === '--to') {
    encoding = args[++i];
  } else {
    files.push(args[i]);
  }
}

// Legacy form: `change_encoding.ts file encoding`
if (files.length === 2 && !(await exists(files[1]))) {
  encoding = files.pop()!;
}

if (!encoding || files.length === 0) {
  console.error('Usage: change_encoding.ts [-t <encoding>] <file>...');
  process.exit(1);
}

const normalize = (e: string) => e.toLowerCase().replace(/[^a-z0-9]/g, '');
let failures = 0;

for (const file of files) {
  if (!(await exists(file))) {
    console.error(`File not found: ${file}`);
    failures++;
    continue;
  }

  const output = await $`file -b --mime-encoding ${file}`.text();
  const oldEncoding = output.trim();

  if (oldEncoding === 'binary') {
    console.error(`Skipped (binary): ${file}`);
    continue;
  }
  if (
    normalize(oldEncoding) === normalize(encoding) ||
    (oldEncoding === 'us-ascii' && normalize(encoding) === 'utf8')
  ) {
    console.log(`Skipped (already ${oldEncoding}): ${file}`);
    continue;
  }

  const abs = path.resolve(file);
  const backup = path.join(BACKUP_ROOT, abs);
  const tmp = `${abs}.tmp`;

  try {
    await $`iconv -f ${oldEncoding} -t ${encoding} ${abs} > ${tmp}`;
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.copyFile(abs, backup);
    await fs.rename(tmp, abs);
    console.log(`${oldEncoding} -> ${encoding}: ${file} (backup: ${backup})`);
  } catch (err: any) {
    await fs.rm(tmp, { force: true });
    console.error(`Failed: ${file}\n${err?.stderr?.toString() ?? err}`);
    failures++;
  }
}

process.exit(failures ? 1 : 0);
