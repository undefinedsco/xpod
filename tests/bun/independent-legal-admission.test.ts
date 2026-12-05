import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { verifyLegalAdmission, verifyMitGrantText, verifyApacheGrantText, verifyIscGrantText, explicitLicenseConflicts } from '../../scripts/lib/independent-admission/legal-admission';
import type { AdmissionContext } from '../../scripts/lib/independent-admission';
const template = readFileSync(new URL('../../packages/xpod-cli/licenses/native/declarations/objects/b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5.txt', import.meta.url));
const normative = template.toString().slice(template.toString().indexOf('Permission is hereby granted'));
test('actual normative grant with preserved holder is recognized without metadata approval', () => {
  const original = Buffer.from('MIT License\n\nCopyright (c) 2025 Example Authors\n\n' + normative);
  expect(verifyMitGrantText(original, template)).toBe(true);
  expect(verifyMitGrantText(readFileSync(new URL('../../LICENSE', import.meta.url)), template)).toBe(true);
  expect(verifyMitGrantText(Buffer.from(original.toString().replaceAll('\n', '\r\n')), template)).toBe(true);
});
test('metadata labels, standard placeholders, modified terms and arbitrary templates do not establish a grant', () => {
  expect(verifyMitGrantText(Buffer.from('MIT'), template)).toBe(false);
  expect(verifyMitGrantText(template, template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from('Copyright (c) 2025 Example Authors\n' + normative + '\nNo commercial distribution.'), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from('Copyright (c) 2025 Example Authors\n' + normative), Buffer.from(normative))).toBe(false);
});
test('JSON legal clearance and callbacks cannot replace real artifact/source capabilities', () => {
  const context = { collectedArtifact: { status: 'verified' }, derivedSource: { sourceSha: 'a'.repeat(40) },
    readOriginal() { throw Error('untrusted callback must not run'); }, readTracked() { throw Error('untrusted callback must not run'); } } as unknown as AdmissionContext;
  const result = verifyLegalAdmission({ legalClearance: true, status: 'passed', license: 'MIT' }, context);
  expect(result.status).toBe('pending'); expect(result.facts.legalQualified).toBe(false);
  expect(result.facts.artifactCustodyVerified || result.facts.immutableSourceVerified).toBe(false);
});

test('explicit non-MIT SPDX or license overrides prevent this grant qualification', () => {
  expect(explicitLicenseConflicts(Buffer.from('// SPDX-License-Identifier: GPL-3.0-only\nexport const x = 1;'))).toEqual([
    'Explicit SPDX expression requires another grant adapter: GPL-3.0-only',
  ]);
  expect(explicitLicenseConflicts(Buffer.from('/* SPDX-License-Identifier: Apache-2.0 */'))).toHaveLength(1);
  expect(explicitLicenseConflicts(Buffer.from('// SPDX-License-Identifier: MIT OR Apache-2.0'))).toHaveLength(1);
  expect(explicitLicenseConflicts(Buffer.from('/* @license Custom-Permission */'))).toHaveLength(1);
  expect(explicitLicenseConflicts(Buffer.from('// Licensed under the Apache License, Version 2.0'))).toHaveLength(1);
  expect(explicitLicenseConflicts(Buffer.from('// Licensed under the MIT License.'))).toEqual([]);
  expect(explicitLicenseConflicts(Buffer.from('/* SPDX-License-Identifier: MIT */\n/** @license MIT */'))).toEqual([]);
  expect(explicitLicenseConflicts(Buffer.from('// See the license documentation for details.'))).toEqual([]);
});

test('central exact source bindings are derived from canonical layout and genuine bytes', async () => {
  const { deriveExactSourceGrantDeclaration } = await import('../../scripts/lib/independent-admission/legal-admission');
  const { createHash } = await import('node:crypto');
  const blobs: Record<string, Buffer> = { 'packages/xpod-client/index.js': Buffer.from('export const x=1;'), LICENSE: Buffer.from('actual notice') };
  const members = [['index.js', blobs['packages/xpod-client/index.js']!], ['LICENSE', blobs.LICENSE!]].map(([path, bytes]) => ({ path: path as string,
    bytes: (bytes as Buffer).length, sha256: createHash('sha256').update(bytes as Buffer).digest('hex'), mode: 0o644 }));
  const source = { trackedPaths: Object.keys(blobs), readTracked: (name: string) => blobs[name]! };
  const derived = deriveExactSourceGrantDeclaration(members, source, 'packages/xpod-client');
  expect(derived.pending).toEqual([]);
  expect(derived.evidence?.files).toEqual([{ path: 'index.js', sourcePath: 'packages/xpod-client/index.js', grantSourcePath: 'LICENSE' },
    { path: 'LICENSE', sourcePath: 'LICENSE', grantSourcePath: 'LICENSE' }]);
  expect(deriveExactSourceGrantDeclaration([{ ...members[0]!, sha256: 'a'.repeat(64) }], source, 'packages/xpod-client').evidence).toBeUndefined();
});


test('Apache canonical original needs both complete normative text and original manifest application', () => {
  const apache = readFileSync(new URL('../../packages/xpod-cli/licenses/native/collection/objects/cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30.txt', import.meta.url));
  expect(verifyApacheGrantText(apache, apache, 'Apache-2.0')).toBe(true);
  expect(verifyApacheGrantText(apache, apache, undefined)).toBe(false);
  expect(verifyApacheGrantText(Buffer.from('Apache-2.0'), apache, 'Apache-2.0')).toBe(false);
  expect(verifyApacheGrantText(Buffer.from(apache.toString() + '\nNo commercial use.'), apache, 'Apache-2.0')).toBe(false);
});

// Existing retained upstream original; framing is presentation, normative grant
// and original holder remain byte-preserved by the admission caller.
test('actual retained Inrupt MIT original permits its unmodified framing and holder', () => {
  const original = readFileSync(new URL('../../packages/xpod-cli/licenses/javascript/objects/844fb3d1fcba1b7b2c04887fa108174167fe4ba40e5a4c6e67490c3b71731b49.txt', import.meta.url));
  expect(verifyMitGrantText(original, template)).toBe(true);
  expect(verifyMitGrantText(Buffer.from(original.toString().replace('Copyright Inrupt Inc.', 'Copyright')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(original.toString().replace('Copyright Inrupt Inc.', 'Copyright [fullname]')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(original.toString().replace('Permission is hereby granted', 'Permission may be granted')), template)).toBe(false);
});

// Exact reviewed original formats observed in the Pi bundle grant fixtures:
// n3 (Markdown "# License" + "The MIT License (MIT)"), process
// ("(The MIT License)" and only the two normative terms single-quoted), and the
// identical Node.js/Joyent dual grant in readable-stream and string_decoder.
const markdownHolder = 'Copyright ©2012–present Example Authors';
const parentheticalHolder = 'Copyright (c) 2013 Example Authors';
const n3Grant = () => '# License\nThe MIT License (MIT)\n' + markdownHolder + '\n\n' + normative;
const processGrant = () => '(The MIT License)\n\n' + parentheticalHolder + '\n\n'
  + normative.replace('(the "Software")', "(the 'Software')").replace('PROVIDED "AS IS"', "PROVIDED 'AS IS'");
const dualGrant = (first = 'Copyright Node.js contributors. All rights reserved.',
  second = 'Copyright Joyent, Inc. and other Node contributors. All rights reserved.', secondTerms = normative) =>
  'Node.js is licensed for use as follows:\n\n"""\n' + first + '\n\n' + normative + '\n"""\n\n'
  + 'This license applies to parts of Node.js originating from the\nhttps://github.com/joyent/node repository:\n\n'
  + '"""\n' + second + '\n' + secondTerms + '\n"""';

test('the four actual Pi original MIT wrappers parse through one normative matcher', () => {
  expect(verifyMitGrantText(Buffer.from(n3Grant()), template)).toBe(true);
  expect(verifyMitGrantText(Buffer.from(processGrant()), template)).toBe(true);
  expect(verifyMitGrantText(Buffer.from(dualGrant()), template)).toBe(true);
  expect(verifyMitGrantText(Buffer.from(dualGrant().replaceAll('\n', '\r\n')), template)).toBe(true);
  // readable-stream and string_decoder differ only in trailing whitespace.
  expect(verifyMitGrantText(Buffer.from(dualGrant() + '\n\n'), template)).toBe(true);
});

test('mutated normative words and un-reviewed punctuation do not establish a grant', () => {
  expect(verifyMitGrantText(Buffer.from(n3Grant().replace('free of charge', 'for a fee')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(n3Grant().replace('without restriction', 'with restriction')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(processGrant().replace("PROVIDED 'AS IS'", "PROVIDED 'AS-IS'")), template)).toBe(false);
  // Only the two named defined terms may be single-quoted; an extra apostrophe
  // is outside the reviewed process format.
  expect(verifyMitGrantText(Buffer.from(processGrant().replace('software', "software'")), template)).toBe(false);
  // Half-converted punctuation is neither canonical nor the reviewed variant.
  expect(verifyMitGrantText(Buffer.from(processGrant().replace("(the 'Software')", '(the "Software")')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant(undefined, undefined, normative.replace('copies', 'copy'))), template)).toBe(false);
});

test('missing or invented holders and unknown wrappers never qualify', () => {
  expect(verifyMitGrantText(Buffer.from(n3Grant().replace(markdownHolder, '')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(processGrant().replace(parentheticalHolder, 'Copyright <year> <copyright holders>')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(processGrant().replace(parentheticalHolder, 'Copyright [fullname]')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant('Copyright All rights reserved.')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant('Copyright Node.js contributors. All rights reserved.', 'Copyright [fullname]')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(n3Grant().replace('# License\n', '## License\n')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(processGrant().replace('(The MIT License)', '(The Apache License)')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(n3Grant().replace('The MIT License (MIT)', 'MIT License, with Commons Clause')), template)).toBe(false);
});

test('dual grant requires both complete grants under the exact Node.js/Joyent headings', () => {
  const firstOnly = dualGrant().slice(0, dualGrant().indexOf('This license applies'));
  expect(verifyMitGrantText(Buffer.from(firstOnly), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant().replace('Node.js is licensed for use as follows:', 'Several licenses apply:')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant().replace('https://github.com/joyent/node repository:', 'https://example.org/ repository:')), template)).toBe(false);
  // A truncated second grant is incomplete, never an implicit continuation.
  expect(verifyMitGrantText(Buffer.from(dualGrant(undefined, undefined, normative.slice(0, normative.indexOf('The above copyright notice')))), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant().replace('"""', '')), template)).toBe(false);
  expect(verifyMitGrantText(Buffer.from(dualGrant() + '\n\nNo commercial distribution.'), template)).toBe(false);
});

test('existing original ISC grant is distinct from MIT and preserves complete normative terms', () => {
  const original = readFileSync(new URL('../../packages/xpod-cli/licenses/native/collection/objects/b29f8b01452350c20dd1af16ef83b598fea3053578ccc1c7a0ef40e57be2620f.txt', import.meta.url));
  expect(verifyIscGrantText(original, original, 'ISC')).toBe(true);
  expect(verifyIscGrantText(original, original, 'MIT')).toBe(false);
  expect(verifyMitGrantText(original, template)).toBe(false);
  expect(verifyIscGrantText(Buffer.from(original.toString().replace('Copyright © 2015, Simonas Kazlauskas', 'Copyright [fullname]')), original, 'ISC')).toBe(false);
  expect(verifyIscGrantText(Buffer.from(original.toString().replace('with or without', 'only with')), original, 'ISC')).toBe(false);
  expect(explicitLicenseConflicts(Buffer.from('// SPDX-License-Identifier: Artistic-2.0'), 'ISC')).toHaveLength(1);
  const ansi = readFileSync(new URL('../../packages/xpod-cli/licenses/javascript/objects/b3eb9d2e054a43a3064af17332fb1839a7dadb205c5371af4789616afb1a117f.txt', import.meta.url));
  expect(explicitLicenseConflicts(ansi, 'ISC')).toHaveLength(1);
  expect(explicitLicenseConflicts(Buffer.from('// Licensed under the ISC License.'), 'ISC')).toEqual([]);
});
