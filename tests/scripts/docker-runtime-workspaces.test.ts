import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Docker runtime workspace packaging', () => {
  it('delivers local resolution archives before both installs', async () => {
    const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
    const ignore = (await readFile(new URL('../../.dockerignore', import.meta.url), 'utf8')).split(/\r?\n/u);
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const archives = Object.values(manifest.resolutions as Record<string, string>)
      .filter(spec => spec.startsWith('file:./vendor/')).map(spec => spec.slice('file:./'.length));
    expect(archives.length).toBeGreaterThan(0);
    for (const archive of archives) {
      expect(archive).toMatch(/^vendor\/[^/]+\.tgz$/u);
      expect(existsSync(path.join(process.cwd(), archive)), `${archive} must exist on disk`).toBe(true);
    }
    expect(ignore).toContain('!vendor/');
    expect(ignore).toContain('!vendor/*.tgz');
    const workspaceInstall = dockerfile.indexOf('bun install --frozen-lockfile');
    expect(dockerfile.slice(0, workspaceInstall)).toContain('COPY vendor/*.tgz ./vendor/');
    // The packed service keeps root resolutions but its `files` omit vendor/.
    const serviceInstall = dockerfile.indexOf('cd /service && bun install --production');
    expect(dockerfile.slice(workspaceInstall, serviceInstall)).toContain('cp /app/vendor/*.tgz /service/vendor/');
  });

  it('includes every repository script the in-image service build runs', async () => {
    const ignore = (await readFile(new URL('../../.dockerignore', import.meta.url), 'utf8')).split(/\r?\n/u);
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const scripts = manifest.scripts as Record<string, string>;
    // The image build runs exactly these commands (service-pack-parent.py BUILD_COMMANDS).
    const bindings = await readFile(new URL('../../qlever/scripts/sdk-service-pack-bindings.py', import.meta.url), 'utf8');
    const buildCommands = /^BUILD_COMMANDS=(.*)$/mu.exec(bindings)?.[1] ?? '';
    const commands = [...buildCommands.matchAll(/\('[\w-]+',\(((?:'[^']*',?)+)\)\)/gu)]
      .map(match => [...match[1].matchAll(/'([^']*)'/gu)].map(word => word[1]).join(' '));
    expect(commands.length).toBeGreaterThan(0);

    // Expand root `bun run <script>` chains and collect the repository files they execute.
    const files = new Set<string>();
    const seen = new Set<string>();
    const visit = (command: string): void => {
      for (const match of command.matchAll(/\b(?:bun|node)\s+((?:scripts|patches)\/[^\s;&|]+)/gu)) files.add(match[1]);
      for (const match of command.matchAll(/\bbun run (?!--filter)([\w:-]+)/gu)) {
        const name = match[1];
        if (seen.has(name) || !scripts[name]) continue;
        seen.add(name);
        visit(scripts[name]);
      }
    };
    commands.forEach(visit);
    expect(files).toContain('scripts/build-agent-cli.ts');
    for (const file of files) {
      expect(existsSync(path.join(process.cwd(), file)), `${file} must exist on disk`).toBe(true);
      const included = ignore.includes(`!${file}`) || ignore.includes(`!${file.split('/')[0]}/**`);
      expect(included, `${file} runs in the image build and must be included in the Docker build context`).toBe(true);
    }
  });

  it('includes authentication postinstall patches before installing dependencies', async () => {
    const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
    const ignore = await readFile(new URL('../../.dockerignore', import.meta.url), 'utf8');
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const installStage = dockerfile.slice(0, dockerfile.indexOf('bun install --frozen-lockfile'));

    // Postinstall helpers live in TWO namespaces with DIFFERENT delivery rules:
    //   scripts/<file> -> needs its own COPY + its own .dockerignore re-include
    //   patches/<file> -> covered by the existing `COPY patches ./patches` and `!patches/**`
    // Each helper must be present in the build context BEFORE `bun install` runs.
    const postinstallScripts = [...manifest.scripts.postinstall.matchAll(/\bbun\s+((?:scripts|patches)\/[^\s;&|]+)/gu)]
      .map((match) => match[1]);
    expect(postinstallScripts.length).toBeGreaterThan(0);
    const patchScripts = postinstallScripts.filter(script => script.startsWith('scripts/'));
    const patchDirScripts = postinstallScripts.filter(script => script.startsWith('patches/'));
    expect(patchScripts.length).toBeGreaterThan(0);
    expect(patchDirScripts.length).toBeGreaterThan(0);
    for (const script of postinstallScripts) {
      expect(existsSync(path.join(process.cwd(), script)), `${script} must exist on disk`).toBe(true);
      expect(installStage, `${script} must be supplied before install runs`)
        .toContain('COPY patches ./patches');
    }
    for (const script of patchScripts) {
      expect(installStage, `${script} must exist before postinstall runs`).toContain(`COPY ${script} ./${script}`);
      expect(ignore, `${script} must be included in the Docker build context`).toContain(`!${script}`);
    }
    for (const script of patchDirScripts) {
      // delivered by the directory COPY, allowed by the patches/ re-include
      expect(installStage).not.toContain(`COPY ${script}`);
      expect(ignore).toContain('!patches/**');
    }
    expect(installStage).toContain('COPY patches ./patches');
    expect(ignore).toContain('!patches/**');
    expect(installStage).toContain('COPY desktop/package.json ./desktop/package.json');
    expect(ignore).toContain('!desktop/package.json');
  });

  it('installs the service workspace closure before copying it into the runtime image', async () => {
    const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain('FROM node:24.23.0-bookworm AS build');
    expect(dockerfile).toContain('FROM node:24.23.0-bookworm-slim AS runtime');
    expect(dockerfile).toContain('COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun');
    expect(dockerfile).toContain('bun --no-env-file dist/runtime/service-entry.js start');
    const runtimeStage = dockerfile.slice(dockerfile.indexOf('FROM node:24.23.0-bookworm-slim AS runtime'));

    expect(dockerfile).toContain('service-pack-cache service');
    expect(dockerfile).toContain('cd /service && bun install --production');
    expect(dockerfile).toContain('--dependency-root /service --runtime-only');
    expect(runtimeStage).toContain('COPY --from=build /service ./');
    expect(runtimeStage).not.toContain('COPY --from=build /app/packages');
    expect(runtimeStage).not.toContain('COPY --from=build /app/desktop');
    expect(runtimeStage).not.toContain('COPY --from=build /app/ui');
    expect(dockerfile).not.toMatch(/XPOD_QLEVER_LOCAL_RUNTIME|qlever-local-runtime/);
  });

  it('includes every exact normal SDK cold/incremental COPY source in the build context', async () => {
    const ignore = await readFile(new URL('../../.dockerignore', import.meta.url), 'utf8');
    const lines = ignore.split(/\r?\n/u);
    expect(lines.includes('!scripts/')).toBe(false);
    expect(lines.includes('!scripts/**')).toBe(false);
    for (const file of [
      '.dockerignore',
      'scripts/lib/module-artifact-limits.json',
      'scripts/agentfs-native-ci/supervise.py',
      'docker/qlever-runtime-sdk/Dockerfile.normal',
      'docker/qlever-runtime-sdk/Dockerfile.normal.incremental',
      'docker/qlever-local-runtime/Dockerfile',
    ]) {
      expect(existsSync(path.join(new URL('../../', import.meta.url).pathname, file)), file).toBe(true);
      expect(lines.filter(line => line === `!${file}`), file).toHaveLength(1);
    }
    expect(lines).toContain('!qlever/');
    // The SDK gates sit under qlever/, which the line above already admits.
    expect(existsSync(path.join(new URL('../../', import.meta.url).pathname, 'qlever/normal-sdk-gates.json'))).toBe(true);
    const dockerfiles = await Promise.all(['Dockerfile.normal', 'Dockerfile.normal.incremental'].map(file =>
      readFile(new URL(`../../docker/qlever-runtime-sdk/${file}`, import.meta.url), 'utf8')));
    for (const dockerfile of dockerfiles) {
      expect(dockerfile).toContain('COPY qlever/normal-sdk-gates.json');
      expect(dockerfile).toContain('COPY scripts/lib/module-artifact-limits.json');
      expect(dockerfile).toContain('COPY scripts/agentfs-native-ci/supervise.py');
    }
  });

  it('starts compose services through Bun instead of Node', async () => {
    const composeFiles = await Promise.all([
      readFile(new URL('../../docker-compose.acceptance.yml', import.meta.url), 'utf8'),
      readFile(new URL('../../docker-compose.cluster.yml', import.meta.url), 'utf8'),
      readFile(new URL('../../docker-compose.standalone.yml', import.meta.url), 'utf8'),
    ]);

    for (const compose of composeFiles) {
      expect(compose).toContain('bun');
      expect(compose).not.toMatch(/\bnode dist\/(?:main|cli\/index)\.js/u);
    }
  });

  it('keeps standalone acceptance on its own issuer and the same service image', async () => {
    const compose = await readFile(new URL('../../docker-compose.acceptance.yml', import.meta.url), 'utf8');
    const standalone = compose.split('\n  standalone:\n')[1]?.split('\n  acceptance:\n')[0];

    expect(standalone).toBeDefined();
    expect(standalone).toContain('image: xpod:local-cloud-acceptance-current');
    expect(standalone).toContain('CSS_BASE_URL: http://standalone.localhost:16320/');
    expect(standalone).toContain('SOLID_OIDC_ISSUER: http://standalone.localhost:16320/');
    expect(standalone).not.toContain('depends_on:');
    expect(compose).not.toContain('XPOD_AUTH_MODE: open');
    expect(compose).not.toContain("XPOD_RDF_NATIVE_SPARQL_ENABLED: 'true'");
  });
});
