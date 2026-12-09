import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import buildTargets from '../../ui/build-targets.json';

const root = path.resolve(import.meta.dirname, '../..');

describe('Xpod web product build contract', () => {
  it('declares Settings independently and uses the authoritative targets in Vite', async () => {
    expect(buildTargets.settings).toEqual({
      base: '/settings/',
      outDir: '../static/settings',
      input: { settings: 'settings.html', dashboard: 'dashboard.html', 'auth-callback': 'auth-callback.html' },
    });
    expect(Object.keys(buildTargets).sort()).toEqual(['app', 'settings']);
    expect(new Set(Object.values(buildTargets).map(target => target.outDir)).size).toBe(2);

    const { default: createConfig } = await import('../../ui/vite.config');
    if (typeof createConfig !== 'function') throw new Error('Expected the Vite target config factory');
    const previous = process.env.BUILD_TARGET;
    try {
      for (const [name, target] of Object.entries(buildTargets)) {
        process.env.BUILD_TARGET = name;
        const config = await createConfig({ command: 'build', mode: 'production' });
        const input = typeof target.input === 'string'
          ? path.resolve(root, 'ui', target.input)
          : Object.fromEntries(Object.entries(target.input).map(([name, file]) => [name, path.resolve(root, 'ui', file)]));
        expect(config.base).toBe(target.base);
        expect(config.build?.outDir).toBe(target.outDir);
        expect(config.build?.rollupOptions?.input).toEqual(input);
      }
    } finally {
      if (previous === undefined) delete process.env.BUILD_TARGET;
      else process.env.BUILD_TARGET = previous;
    }
  });

  it('builds the auth callback into the settings target instead of a second copy', () => {
    // The callback imports the same session and app chunks as settings; a separate target shipped
    // a near-identical copy of the browser engine.
    expect(buildTargets.settings.input['auth-callback']).toBe('auth-callback.html');
    expect(buildTargets).not.toHaveProperty('authCallback');
    expect(Object.values(buildTargets).map(target => target.outDir)).not.toContain('../static/auth-callback');
    expect(existsSync(path.join(root, 'static/auth-callback'))).toBe(false);
  });

  it('builds the dashboard document into the settings target instead of a second shell', () => {
    // Both documents render XpodProductEntry; a separate target shipped every shell chunk twice.
    expect(buildTargets.settings.input.dashboard).toBe('dashboard.html');
    expect(buildTargets).not.toHaveProperty('dashboard');
    expect(existsSync(path.join(root, 'static/dashboard'))).toBe(false);
  });

  it('keeps the Inrupt verifier on the current Xpod instead of exposing a provider chooser', () => {
    const smokeSource = readFileSync(path.join(root, 'ui/src/inrupt-smoke.ts'), 'utf8');

    expect(buildTargets.app.input['inrupt-smoke']).toBe('inrupt-smoke.html');
    expect(Object.values(buildTargets.settings.input)).not.toContain('inrupt-smoke.html');
    expect(smokeSource).toContain('requireCurrentXpodUrl');
    expect(smokeSource).not.toContain("params.get('issuer') || window.location.origin");
    expect(smokeSource).toContain('Current Xpod OIDC Issuer');
  });

  it('builds app and the settings shell (dashboard and callback included) from the aggregate UI command', () => {
    const uiPackage = JSON.parse(readFileSync(path.join(root, 'ui/package.json'), 'utf8'));
    const rootPackage = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

    expect(uiPackage.scripts['build:settings']).toBe('tsc -b && BUILD_TARGET=settings vite build');
    expect(uiPackage.scripts['build:all']).toBe('bun run build:app && bun run build:settings');
    expect(uiPackage.scripts).not.toHaveProperty('build:dashboard');
    expect(rootPackage.scripts['build:ui']).toBe('bun run --filter ui build:all');
  });

  it('provides a Settings HTML and React entry behind the web-light product boundary', () => {
    const html = readFileSync(path.join(root, 'ui/settings.html'), 'utf8');
    const entry = readFileSync(path.join(root, 'ui/src/settings.tsx'), 'utf8');

    expect(html).toContain('/src/settings.tsx');
    // The Settings document mounts the product boundary, not the desktop workspace:
    // the heavy XpodShellApp chunk stays lazy and is only reachable through the
    // preload bridge declared by XpodProductEntry.
    expect(entry).toContain("import { XpodProductEntry } from './XpodProductEntry'");
    expect(entry).toContain('<XpodProductEntry />');
    expect(entry).toContain('<XpodThemeProvider>');
    expect(entry).not.toContain('XpodShellApp');
  });

  it('serves canonical product documents during Vite dev while leaving APIs proxied', async () => {
    const { developmentDocumentPath } = await import('../../ui/vite.config');
    for (const route of ['/ai-connections', '/ai-config/model-assignments']) {
      expect(developmentDocumentPath(`${route}?login=return`, 'GET', 'text/html')).toBe('/settings.html?login=return');
      expect(developmentDocumentPath(route, 'GET', 'application/json')).toBeUndefined();
    }
    expect(developmentDocumentPath('/network', 'GET', 'text/html')).toBe('/dashboard.html');
    expect(developmentDocumentPath('/status/overview', 'GET', 'text/html')).toBe('/dashboard.html');
    expect(developmentDocumentPath('/auth/callback?state=test', 'GET', 'text/html')).toBe('/auth-callback.html?state=test');
  });

  it('provides a callback HTML and React entry that routes through the product boundary', () => {
    const html = readFileSync(path.join(root, 'ui/auth-callback.html'), 'utf8');
    const entry = readFileSync(path.join(root, 'ui/src/auth-callback.tsx'), 'utf8');
    const desktopCallback = readFileSync(path.join(root, 'ui/src/DesktopOidcCallback.tsx'), 'utf8');

    expect(html).toContain('/src/auth-callback.tsx');
    // The callback document mounts the boundary in callback mode; the desktop
    // callback engine and the destination hand-off stay in the lazy desktop chunk.
    expect(entry).toContain("import { XpodProductEntry } from './XpodProductEntry'");
    expect(entry).toContain('<XpodProductEntry callback />');
    expect(entry).toContain('<XpodThemeProvider>');
    expect(entry).not.toContain('XpodOidcCallbackApp');
    expect(entry).not.toContain('XpodShellApp');
    expect(entry).not.toContain("destination.app === 'dashboard'");
    expect(desktopCallback).toContain('XpodOidcCallbackApp');
    expect(desktopCallback).toContain('resolveCallbackProductDestination');
    expect(desktopCallback).toContain('<XpodShellApp');
    expect(desktopCallback).not.toContain("destination.app === 'dashboard'");
    expect(desktopCallback).toContain('initialPathname={destination.pathname}');
    expect(desktopCallback).toContain("window.history.replaceState({}, '', destination.target)");
  });

  it('keeps the desktop workspace behind the preload-bridge product boundary', () => {
    const boundary = readFileSync(path.join(root, 'ui/src/XpodProductEntry.tsx'), 'utf8');

    // The preload bridge, never viewport or hostname, declares the desktop host.
    expect(boundary).toContain("getXpodAuthSurfaceHost() === 'window'");
    expect(boundary).toContain("import('./XpodShellApp')");
    expect(boundary).toContain("import('./DesktopOidcCallback')");
    expect(boundary).toContain("import('./pages/WebDesktopEntry')");
    // Web documents resolve to the lightweight entry; a browser callback never
    // initialises the desktop Solid session.
    expect(boundary).toContain('<WebDesktopEntry />');
    expect(boundary).toContain('<DesktopCallback />');
  });
});
