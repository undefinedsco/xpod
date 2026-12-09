export function licenseOf(manifest: { license?: unknown; licenses?: unknown }): string {
  const value = manifest.license ?? manifest.licenses;
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { type?: unknown }).type === 'string') return (value as { type: string }).type;
  if (Array.isArray(value)) return value.map(row => (typeof row === 'string' ? row : (row as { type?: string })?.type ?? '')).filter(Boolean).join(' OR ');
  return '';
}

export function serializeReleaseSbom(
  manifest: { name: string; version: string },
  dependencies: readonly { name: string; version: string; license?: unknown; licenses?: unknown }[],
): string {
  const components = dependencies.map(dependency => {
    const license = licenseOf(dependency);
    return {
      type: 'library', name: dependency.name, version: dependency.version,
      purl: `pkg:npm/${dependency.name.replace('@', '%40')}@${dependency.version}`,
      ...(license ? { licenses: [{ expression: license }] } : {}),
    };
  });
  return JSON.stringify({
    bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
    metadata: { component: { type: 'application', name: manifest.name, version: manifest.version } }, components,
  }, null, 2) + '\n';
}
