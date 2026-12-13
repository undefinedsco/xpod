import { createHash } from 'node:crypto';

/**
 * Exact license grant text predicates shared by module packaging and, until it
 * is removed, the source-registration admission (docs/retire-source-registration.md
 * §8). Text checks only: callers verify where the bytes came from.
 */
// Reuse the existing SPDX MIT standard-template material, not another license
// catalog. A changed template requires code review rather than candidate policy.
const MIT_TEMPLATE = 'packages/xpod-cli/licenses/native/declarations/objects/b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5.txt';
const ISC_TEMPLATE_SHA = 'b29f8b01452350c20dd1af16ef83b598fea3053578ccc1c7a0ef40e57be2620f';
const ISC_TEMPLATE = 'packages/xpod-cli/licenses/native/collection/objects/' + ISC_TEMPLATE_SHA + '.txt';
const APACHE_TEMPLATE = 'packages/xpod-cli/licenses/native/collection/objects/cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30.txt';
const APACHE_TEMPLATE_SHA = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
const MIT_TEMPLATE_SHA = 'b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5';
/** Same reviewed standard originals, exported for root-service adapters that
 * must apply the existing text predicates rather than a second catalog. */
export const LEGAL_GRANT_TEMPLATE_PATHS = Object.freeze({ mit: MIT_TEMPLATE,
  isc: ISC_TEMPLATE, apache: APACHE_TEMPLATE });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();

function originalCopyrightLines(lines: string[]): boolean {
  return lines.length > 0 && !lines.some(line => {
    if (!/^Copyright\s+/iu.test(line) || /<year>|<copyright holders?>|\[year\]|\[fullname\]|\[copyright holders?\]/iu.test(line)) return true;
    const holder = line.replace(/^Copyright\s+(?:(?:\(c\)|©)\s*)?/iu, '').replace(/^\[?\d{4}\]?[\d\s,–—-]*/u, '')
      .replace(/(?:^|[.\s]+)all rights reserved\.?$/iu, '').replace(/^\[|\]$/gu, '').trim();
    return !/[\p{L}]/u.test(holder) || /^(?:copyright holders?|fullname|name|year|authors?)\.?$/iu.test(holder);
  });
}

const MIT_GRANT_MARKER = 'Permission is hereby granted';
const MIT_SINGLE_HEADINGS: ReadonlySet<string> = new Set(['MIT License', 'The MIT License (MIT)', '(The MIT License)']);
// Two complete grants retained from Node.js and the original Joyent tree.
const MIT_DUAL_GRANT = /^Node\.js is licensed for use as follows:\n\n"""\n([\s\S]*?)\n"""\n\nThis license applies to parts of Node\.js originating from the\nhttps:\/\/github\.com\/joyent\/node repository:\n\n"""\n([\s\S]*?)\n"""$/u;

function verifyMitGrantBlock(text: string, normative: string, single: boolean): boolean {
  const offset = text.indexOf(MIT_GRANT_MARKER);
  if (offset < 0) return false;
  const lines = text.slice(0, offset).split('\n').map(line => line.trim()).filter(Boolean);
  if (single) {
    if ((lines[0] === '# License' && lines[1] === 'The MIT License (MIT)')
      || (lines[0] === '(The MIT License)' && lines[1] === 'MIT License')) lines.splice(0, 2);
    else if (MIT_SINGLE_HEADINGS.has(lines[0] ?? '')) lines.shift();
  }
  if (!originalCopyrightLines(lines)) return false;
  const terms = normalize(text.slice(offset));
  return terms === normative || (single && terms === normative
    .replace('(the "Software")', "(the 'Software')").replace('PROVIDED "AS IS"', "PROVIDED 'AS IS'"));
}

/** Exact normative MIT terms plus an actual retained copyright notice. This is
 * a text predicate only. The caller separately verifies origin and retention. */
export function verifyMitGrantText(original: Buffer, standardTemplate: Buffer): boolean {
  if (hash(standardTemplate) !== MIT_TEMPLATE_SHA) return false;
  let text = original.toString('utf8').replace(/\r\n/gu, '\n').trim();
  if (text.endsWith('End license text.Source Distributions')) text = text.slice(0, -'Source Distributions'.length);
  if (text.startsWith('Begin license text.\n') && text.endsWith('\nEnd license text.')) text = text.slice('Begin license text.\n'.length, -'\nEnd license text.'.length).trim();
  const template = standardTemplate.toString('utf8');
  const templateOffset = template.indexOf(MIT_GRANT_MARKER);
  if (templateOffset < 0) return false;
  const normative = normalize(template.slice(templateOffset));
  const dual = MIT_DUAL_GRANT.exec(text);
  return dual ? verifyMitGrantBlock(dual[1]!, normative, false) && verifyMitGrantBlock(dual[2]!, normative, false)
    : verifyMitGrantBlock(text, normative, true);
}
/** Full unchanged ISC grant and an actual original holder, scoped only by an
 * original manifest that declares ISC. No inference from SPDX labels alone. */
export function verifyIscGrantText(original: Buffer, standard: Buffer, declaredLicense: unknown): boolean {
  if (declaredLicense !== 'ISC' || hash(standard) !== ISC_TEMPLATE_SHA) return false;
  const text = original.toString('utf8').replace(/\r\n/gu, '\n').trim();
  const marker = 'Permission to use, copy, modify, and/or distribute this software';
  const offset = text.indexOf(marker), template = standard.toString('utf8');
  if (offset < 0 || text.indexOf(marker, offset + marker.length) !== -1) return false;
  const lines = text.slice(0, offset).split('\n').map(line => line.trim()).filter(Boolean);
  if (lines[0] === 'ISC License' || lines[0] === 'The ISC License') lines.shift();
  return originalCopyrightLines(lines) && normalize(text.slice(offset)) === normalize(template.slice(template.indexOf(marker)));
}
/** The unchanged Apache text alone is a template, not a package grant.
 * Application must additionally come from the registry-original manifest;
 * actual source copyright/NOTICE preservation is checked by the caller. */
export function verifyApacheGrantText(original: Buffer, standard: Buffer, declaredLicense: unknown): boolean {
  if (declaredLicense !== 'Apache-2.0' || hash(standard) !== APACHE_TEMPLATE_SHA) return false;
  const marker = 'END OF TERMS AND CONDITIONS';
  const actual = original.toString('utf8'), template = standard.toString('utf8');
  const at = actual.indexOf(marker), end = template.indexOf(marker);
  if (at < 0 || end < 0 || actual.indexOf(marker, at + marker.length) !== -1) return false;
  // The optional appendix is application guidance. TypeScript's original
  // LICENSE retains all nine normative sections, omits that appendix, and
  // prints the four section-4 conditions without their (a)-(d) list markers.
  const normative = (text: string) => normalize(text.replace(/^[ \t]*\([abcd]\)[ \t]+/gmu, ''));
  const tail = normalize(actual.slice(at + marker.length));
  return normative(actual.slice(0, at)) === normative(template.slice(0, end))
    && (!tail || tail === normalize(template.slice(end + marker.length)));
}
const explicitGrantNames = {
  MIT: /^(?:the )?MIT(?: License)?\.?$/u,
  ISC: /^(?:the )?ISC(?: License)?\.?$/u,
  'Apache-2.0': /^(?:the )?Apache License,? Version 2\.0(?: \(the "License"\))?[.;]?$/u,
  'BSD-2-Clause': /^(?:the )?BSD-2-Clause(?: License)?\.?$/u,
};

/** Flags explicit SPDX or named declarations outside the selected grant. */
export function explicitLicenseConflicts(bytes: Buffer, allowed: keyof typeof explicitGrantNames = 'MIT'): string[] {
  const text = bytes.toString('utf8');
  const declarations: string[] = [];
  for (const match of text.matchAll(/SPDX-License-Identifier:[ \t]*([^\r\n]+)/gu)) {
    const expression = match[1]!.replace(/[ \t]*(?:\*\/|-->|#>)[ \t]*$/u, '').trim();
    if (expression !== allowed) declarations.push('Explicit SPDX expression requires another grant adapter: ' + expression);
  }
  // Named @license/@licence declarations are explicit overrides, unlike generic
  // references to licenses in explanatory comments. No provider/license catalog.
  for (const match of text.matchAll(/@licen[cs]e[ \t]+([^\r\n]+)/gu)) {
    const declaration = match[1]!.replace(/[ \t]*(?:\*\/|-->)[ \t]*$/u, '').trim();
    if (declaration !== allowed) declarations.push('Explicit license declaration requires another grant adapter: ' + declaration);
  }
  for (const match of text.matchAll(/^[ \t]*(?:(?:\/\/|#|\*|<!--)[ \t]*)?(?:Licensed (?:under|on the terms of)|License:|Licensing:)[ \t]+([^\r\n]+)/gmu)) {
    const declaration = match[1]!.replace(/[ \t]*(?:\*\/|-->)[ \t]*$/u, '').trim();
    if (!explicitGrantNames[allowed].test(declaration)) declarations.push('Explicit license declaration requires another grant adapter: ' + declaration);
  }
  return [...new Set(declarations)].map(message => allowed === 'MIT' ? message : message.replace('another grant adapter', 'a grant outside ' + allowed + ' scope'));
}
