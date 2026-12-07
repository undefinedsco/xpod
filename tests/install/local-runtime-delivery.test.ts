import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const repoRoot = process.cwd();
const requireFromRepo = createRequire(`${repoRoot}/package.json`);
const platformBinaries = requireFromRepo('./scripts/platform-binaries.cjs') as {
  resolvePlatformTarget(target: string): {
    packageName: string;
  };
};
const buildPlatformPackage = requireFromRepo('./scripts/build-platform-package.cjs') as {
  createStagePackageJson(rootPackage: Record<string, unknown>, target: { packageName: string; os: string[]; cpu: string[]; binaryName: string }): Record<string, unknown>;
};
describe('local runtime delivery contract', () => {
  it('keeps every remote QLever build script visible to Git', () => {
    const scripts = [
      'qlever/scripts/build-qlever-runtime-sdk.sh',
      'qlever/scripts/build-macos-local-runtime.sh',
      'qlever/scripts/resolve-runtime-sdk-build.sh',
      'qlever/scripts/run-focused-native-build.sh',
    ];

    for (const script of scripts) {
      expect(existsSync(path.join(repoRoot, script))).toBe(true);
      const result = spawnSync('git', ['check-ignore', '--no-index', '-q', script], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(result.status, `${script} is hidden by .gitignore: ${result.stderr}`).toBe(1);
    }
  });

  it('executes SQLite RDF, FTS and vector conformance in the installed npm package', () => {
    const smoke = readFileSync(path.join(repoRoot, 'scripts/package-consumer-smoke.cjs'), 'utf8');
    expect(smoke).toContain('run-installed-qlever-conformance.js');
    expect(smoke).toContain("XPOD_QLEVER_CONFORMANCE_BACKEND: 'sqlite'");
    expect(smoke).toContain("report.semantic?.engine !== 'local-embedded-rdf3x-authority'");
    expect(smoke).toContain('report.semantic.results?.length !== 16');
    expect(smoke).toContain('Object.keys(report.search ?? {}).length !== 9');
    expect(smoke).not.toContain('XPOD_QLEVER_LOCAL_RUNTIME_COMMAND');
  });

  it('builds the service image independently of the SQLite QLever runtime', () => {
    const dockerfile = readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
    const candidate = readFileSync(path.join(repoRoot, '.github/workflows/candidate.yml'), 'utf8');
    expect(dockerfile).toContain('FROM node:24.23.0-bookworm-slim AS runtime');
    expect(dockerfile).toContain('COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun');
    expect(dockerfile).toContain('ENTRYPOINT []');
    expect(dockerfile).not.toMatch(/XPOD_QLEVER_LOCAL_RUNTIME|qlever-local-runtime/);
    expect(candidate).not.toMatch(/XPOD_QLEVER_LOCAL_RUNTIME_IMAGE|publish_qlever_local_runtime|publish_qlever_runtime_sdk/);
  });

  it('patches clean dependencies and builds the product before the native image gate', () => {
    const workflow = readFileSync(
      path.join(repoRoot, '.github/workflows/publish-qlever-local-runtime.yml'),
      'utf8',
    );

    const install = workflow.indexOf('bun install --frozen-lockfile --ignore-scripts');
    const patchDependencies = workflow.indexOf('bun run postinstall');
    const buildProduct = workflow.indexOf('bun run build');
    const buildImage = workflow.indexOf('name: Build the exact local runtime image');
    const exerciseCredentialPath = workflow.indexOf(
      'name: Exercise the Gateway credential path against the exact image',
    );

    expect(install).toBeGreaterThan(-1);
    expect(patchDependencies).toBeGreaterThan(install);
    expect(buildProduct).toBeGreaterThan(patchDependencies);
    expect(buildImage).toBeGreaterThan(buildProduct);
    expect(exerciseCredentialPath).toBeGreaterThan(buildImage);
    expect(workflow.slice(exerciseCredentialPath)).not.toContain('bun run build');
  });

  it('ships the platform binary and source sidecar without a QLever runtime', () => {
    const target = platformBinaries.resolvePlatformTarget('darwin-arm64');
    const packageJson = buildPlatformPackage.createStagePackageJson({
      name: '@undefineds.co/xpod',
      version: '0.0.0-test',
      license: 'MIT',
    }, {
      ...target,
      os: ['darwin'],
      cpu: ['arm64'],
      binaryName: 'xpod',
    });
    expect(packageJson.files).toEqual(['xpod', 'SOURCE', 'README.md', 'LICENSE']);
    expect(packageJson.xpodEmbeddedSource).toBe('./SOURCE/SOURCE-MANIFEST.json');
    expect(packageJson).not.toHaveProperty('xpodQleverLocalRuntime');

    const launcher = readFileSync(path.join(repoRoot, 'bin/xpod.js'), 'utf8');
    expect(launcher).not.toMatch(/xpodQleverLocalRuntime|XPOD_QLEVER_LOCAL_RUNTIME_COMMAND/);
  });

  it('keeps the consumer smoke embedded-source verifier lazy so the isolated child copy cannot miss a repo helper', () => {
    const smoke = readFileSync(path.join(repoRoot, 'scripts', 'package-consumer-smoke.cjs'), 'utf8');
    const helperRequire = "require('./lib/embedded-native-source.cjs')";
    const functionIndex = smoke.indexOf('function verifyInstalledEmbeddedSource');
    const requireIndex = smoke.indexOf(helperRequire);

    expect(functionIndex).toBeGreaterThan(-1);
    expect(requireIndex).toBeGreaterThan(functionIndex);
    // No repo helper require may sit before the verifier, otherwise the byte
    // copy placed in the consumer dir would fail before the child can start.
    expect(smoke.slice(0, functionIndex)).not.toContain(helperRequire);
    expect(smoke).toContain('verifyInstalledNativeSource');
    expect(smoke).toContain('xpodEmbeddedSourceSha256');
  });
});
