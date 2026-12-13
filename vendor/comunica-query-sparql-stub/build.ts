import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { c as createTar } from 'tar';
import { RELEASE_TAR_MTIME } from '../../scripts/module-release/stamp-repository';
const root = import.meta.dirname;
const output = path.join(root, '../comunica-query-sparql-stub.tgz');
await createTar({ file: output, gzip: true, cwd: root, prefix: 'package', portable: true,
  mtime: RELEASE_TAR_MTIME, noDirRecurse: true }, ['LICENSE', 'README.md', 'index.cjs', 'index.d.ts', 'index.mjs', 'package.json']);
console.log(JSON.stringify({ bytes: readFileSync(output).length, sha256: createHash('sha256').update(readFileSync(output)).digest('hex') }));
