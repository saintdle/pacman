import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const DOCKER_REPO_RE = /^docker\.io\/([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+)$/;
const BUMPS = new Set(['patch', 'minor', 'major']);
const REQUIRED_GATES = ['lint', 'unit', 'mongo', 'postgres'];
const ACCEPTED_MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const APP_RUNTIME_FILES = new Set([
  '.dockerignore',
  '.nvmrc',
  'docker/Dockerfile',
  'package.json',
  'package-lock.json',
  'tools/healthcheck.js',
  'tools/demo-exec-probe.js',
  'tools/simulate-users.js',
]);
const APP_RUNTIME_PREFIXES = ['demo-fixtures/', 'proto/', 'public/', 'src/', 'tools/simulator/'];

function parseVersion(value, source) {
  const match = VERSION_RE.exec(value ?? '');
  if (!match) throw new Error(`${source} must use canonical MAJOR.MINOR.PATCH format: ${value}`);
  return match.slice(1).map(Number);
}

function compareVersions(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function bumpVersion([major, minor, patch], bump) {
  if (bump === 'major') return [major + 1, 0, 0];
  if (bump === 'minor') return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function gitRaw(...args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function isAncestor(ancestor, descendant) {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { encoding: 'utf8' });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`Unable to compare release source ancestry: ${result.stderr || result.error?.message || 'git failed'}`);
}

function isAppRuntimePath(filePath) {
  return APP_RUNTIME_FILES.has(filePath) || APP_RUNTIME_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

export function classifyReleasePaths(paths) {
  return {
    appRuntimeChanged: paths.some(isAppRuntimePath),
    chartChanged: paths.some((p) => p.startsWith('charts/pacman/')),
  };
}

function changedPaths(baseSha, currentSha) {
  if (!baseSha || /^0+$/.test(baseSha)) {
    return gitRaw('ls-tree', '-r', '--name-only', '-z', currentSha).split('\0').filter(Boolean);
  }
  return gitRaw('diff', '--name-only', '--no-renames', '-z', baseSha, currentSha).split('\0').filter(Boolean);
}

function readPreviousPackageVersion(baseSha) {
  if (!baseSha || /^0+$/.test(baseSha)) return null;
  try {
    return JSON.parse(git('show', `${baseSha}:package.json`)).version;
  } catch {
    return null;
  }
}

function tagReleases() {
  return git('tag', '--list', 'pacman-v*', '--sort=-version:refname')
    .split('\n')
    .filter(Boolean)
    .map((tag) => {
      const version = tag.replace(/^pacman-v/, '');
      return { tag, version, sourceSha: git('rev-list', '-n', '1', tag), parsedVersion: parseVersion(version, 'release tag') };
    });
}

function formatOutputs(opts) {
  return {
    version: opts.version ?? '',
    source: opts.source,
    existing_release: String(Boolean(opts.existingRelease)),
    current_version: opts.currentVersion,
    previous_version: opts.previousVersion ?? 'none',
    latest_release: opts.latestRelease ?? 'none',
    tag: opts.tag ?? '',
    app_release_eligible: String(opts.appReleaseEligible),
    chart_changed: String(opts.chartChanged),
    release_reason: opts.releaseReason,
  };
}

export function resolveReleaseVersion(environment = process.env) {
  const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const packageLock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  const currentVersion = parseVersion(packageJson.version, 'package.json version').join('.');
  const lockfileVersion = packageLock.packages?.['']?.version;
  if (lockfileVersion !== packageJson.version) {
    throw new Error(`package-lock.json version ${lockfileVersion} does not match package.json version ${packageJson.version}`);
  }

  const currentCommit = environment.GITHUB_SHA;
  if (!currentCommit) throw new Error('GITHUB_SHA is required to resolve a release');
  const baseSha = environment.RELEASE_BASE_SHA ?? '';
  const manual = (environment.GITHUB_EVENT_NAME ?? 'push') === 'workflow_dispatch';
  const manualBump = environment.RELEASE_BUMP ?? '';
  if (manual && !BUMPS.has(manualBump)) {
    throw new Error(`manual release requires an explicit patch, minor, or major bump: ${manualBump}`);
  }

  const releases = tagReleases();
  const latest = releases[0] ?? null;
  const latestRelease = latest?.version ?? null;
  const previousVersion = readPreviousPackageVersion(baseSha);
  const pathClassification = classifyReleasePaths(manual ? [] : changedPaths(baseSha, currentCommit));

  if (!manual && !pathClassification.appRuntimeChanged) {
    const releaseReason = pathClassification.chartChanged ? 'chart-only' : 'no-runtime-change';
    return formatOutputs({
      source: releaseReason,
      currentVersion,
      previousVersion,
      latestRelease,
      appReleaseEligible: false,
      chartChanged: pathClassification.chartChanged,
      releaseReason,
    });
  }

  const existingRelease = releases.find((r) => r.sourceSha === currentCommit);
  if (existingRelease) {
    return formatOutputs({
      version: existingRelease.version,
      source: 'existing release',
      existingRelease: true,
      currentVersion,
      previousVersion,
      latestRelease,
      tag: existingRelease.tag,
      appReleaseEligible: true,
      chartChanged: pathClassification.chartChanged,
      releaseReason: 'existing-release',
    });
  }

  if (latest && !isAncestor(latest.sourceSha, currentCommit)) {
    if (isAncestor(currentCommit, latest.sourceSha)) {
      return formatOutputs({
        source: 'older source retry',
        currentVersion,
        previousVersion,
        latestRelease,
        appReleaseEligible: false,
        chartChanged: pathClassification.chartChanged,
        releaseReason: 'older-source',
      });
    }
    throw new Error(`release source ${currentCommit} diverges from latest published source ${latest.sourceSha}`);
  }

  const parsedCurrent = parseVersion(currentVersion, 'package.json version');
  const hasPackageOverride = previousVersion !== null && previousVersion !== packageJson.version;
  const baseVersion = latest && compareVersions(latest.parsedVersion, parsedCurrent) > 0 ? latest.parsedVersion : parsedCurrent;

  let releaseVersion;
  let source;
  if (hasPackageOverride) {
    releaseVersion = parsedCurrent;
    source = 'package.json override';
  } else if (manual) {
    releaseVersion = bumpVersion(latest?.parsedVersion ?? baseVersion, manualBump);
    source = `manual ${manualBump} release`;
  } else {
    releaseVersion = bumpVersion(baseVersion, 'patch');
    source = 'automatic patch increment';
  }

  if (latest && compareVersions(releaseVersion, latest.parsedVersion) <= 0) {
    throw new Error(`release version ${releaseVersion.join('.')} is not newer than ${latestRelease}`);
  }

  const version = releaseVersion.join('.');
  return formatOutputs({
    version,
    source,
    currentVersion,
    previousVersion,
    latestRelease,
    tag: `pacman-v${version}`,
    appReleaseEligible: true,
    chartChanged: pathClassification.chartChanged,
    releaseReason: manual ? `manual-${manualBump}` : 'runtime-change',
  });
}

export function verifyReleaseDigest(recordedDigest, imageDigest) {
  if (!DIGEST_RE.test(recordedDigest ?? '') || !DIGEST_RE.test(imageDigest ?? '') || recordedDigest !== imageDigest) {
    throw new Error(`Immutable release digest mismatch: recorded ${recordedDigest}, found ${imageDigest}`);
  }
  return imageDigest;
}

function parseBoolFlag(value, label) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${label} must be true or false: ${value}`);
}

function validationPassed(validation) {
  if (typeof validation === 'string') return validation === 'success';
  return REQUIRED_GATES.every((gate) => validation?.[gate] === 'success');
}

export async function executeReleasePolicy(input, effects = {}) {
  const noEffects = { verifyImage: false, publish: false, createRelease: false, dispatch: false };
  if (!validationPassed(input.validation) || !parseBoolFlag(input.appReleaseEligible, 'app release eligibility')) {
    return noEffects;
  }

  const existingRelease = parseBoolFlag(input.existingRelease, 'existing release flag');
  const version = parseVersion(input.version, 'release version');
  let plan;
  if (!existingRelease) {
    plan = { verifyImage: true, publish: true, createRelease: true, dispatch: true };
  } else {
    const latestRelease = parseVersion(input.latestRelease, 'latest release');
    if (input.recordedDigest !== undefined || input.imageDigest !== undefined) {
      verifyReleaseDigest(input.recordedDigest, input.imageDigest);
    }
    plan = { verifyImage: true, publish: false, createRelease: false, dispatch: compareVersions(version, latestRelease) >= 0 };
  }

  if (plan.publish) await effects.publish?.();
  if (plan.verifyImage) await effects.verifyImage?.();
  if (plan.createRelease) await effects.createRelease?.();
  if (plan.dispatch) await effects.dispatch?.();
  return plan;
}

function failClosed(message) {
  return new Error(`${message}; refusing release publication`);
}

export async function inspectDockerHubReleaseTag({ imageName, version, username, password, fetchImpl = globalThis.fetch } = {}) {
  const repoMatch = DOCKER_REPO_RE.exec(imageName ?? '');
  if (!repoMatch) throw failClosed('IMAGE_NAME must be a Docker Hub image such as docker.io/owner/repository');
  if (!VERSION_RE.test(version ?? '')) throw failClosed(`VERSION_TAG must be canonical MAJOR.MINOR.PATCH: ${version}`);
  if (typeof fetchImpl !== 'function') throw failClosed('Fetch is unavailable for Docker Hub verification');
  if (!username || !password) throw failClosed('Docker Hub pull credentials are unavailable');

  const repository = repoMatch[1];
  const tokenUrl = new URL('https://auth.docker.io/token');
  tokenUrl.searchParams.set('service', 'registry.docker.io');
  tokenUrl.searchParams.set('scope', `repository:${repository}:pull`);
  const basicAuth = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');

  let tokenResponse;
  try {
    tokenResponse = await fetchImpl(tokenUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Basic ${basicAuth}` },
      redirect: 'error',
    });
  } catch {
    throw failClosed('Docker Hub token request failed');
  }
  if (tokenResponse.status !== 200) throw failClosed(`Docker Hub token request returned HTTP ${tokenResponse.status}`);

  let tokenBody;
  try {
    tokenBody = await tokenResponse.json();
  } catch {
    throw failClosed('Docker Hub token response was not valid JSON');
  }
  const token = tokenBody?.token ?? tokenBody?.access_token;
  if (typeof token !== 'string' || !token) throw failClosed('Docker Hub token response did not contain a bearer token');

  const encodedRepo = repository.split('/').map(encodeURIComponent).join('/');
  const manifestUrl = new URL(`https://registry-1.docker.io/v2/${encodedRepo}/manifests/${encodeURIComponent(version)}`);
  let manifestResponse;
  try {
    manifestResponse = await fetchImpl(manifestUrl, {
      method: 'HEAD',
      headers: { Accept: ACCEPTED_MANIFEST_TYPES, Authorization: `Bearer ${token}` },
      redirect: 'manual',
    });
  } catch {
    throw failClosed('Docker Hub manifest request failed');
  }

  if (manifestResponse.status === 404) return { exists: false };
  if (manifestResponse.status === 200) return { exists: true };
  throw failClosed(`Docker Hub manifest request returned HTTP ${manifestResponse.status}; tag availability is unknown`);
}

export async function assertReleaseImageTagAbsent(options) {
  const result = await inspectDockerHubReleaseTag(options);
  if (result.exists) {
    throw failClosed(`Docker Hub already contains ${options.imageName}:${options.version}`);
  }
  return result;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'resolve') {
    for (const [k, v] of Object.entries(resolveReleaseVersion())) console.log(`${k}=${v}`);
    return;
  }
  if (command === 'verify-digest') {
    verifyReleaseDigest(args[0], args[1]);
    return;
  }
  if (command === 'policy') {
    const requested = [];
    const plan = await executeReleasePolicy({
      validation: process.env.RELEASE_VALIDATION_RESULT,
      appReleaseEligible: process.env.APP_RELEASE_ELIGIBLE,
      existingRelease: process.env.EXISTING_RELEASE,
      version: process.env.RELEASE_VERSION,
      latestRelease: process.env.LATEST_RELEASE,
    }, {
      verifyImage: () => requested.push('verify-image'),
      publish: () => requested.push('publish'),
      createRelease: () => requested.push('create-release'),
      dispatch: () => requested.push('dispatch'),
    });
    const output = {
      verify_image: String(requested.includes('verify-image')),
      publish: String(requested.includes('publish')),
      create_release: String(requested.includes('create-release')),
      dispatch: String(requested.includes('dispatch')),
    };
    for (const [k, v] of Object.entries(output)) {
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
      else console.log(`${k}=${v}`);
    }
    if (!validationPassed(process.env.RELEASE_VALIDATION_RESULT)) {
      console.log('Release effects are blocked because same-SHA validation did not succeed.');
    }
    if (plan.verifyImage && !plan.dispatch && process.env.EXISTING_RELEASE === 'true') {
      console.log(`Skipping chart dispatch for older replay ${process.env.RELEASE_VERSION}; latest is ${process.env.LATEST_RELEASE}.`);
    }
    return;
  }
  if (command === 'guard-image') {
    await assertReleaseImageTagAbsent({
      imageName: process.env.IMAGE_NAME,
      version: process.env.VERSION_TAG,
      username: process.env.DOCKERHUB_USERNAME,
      password: process.env.DOCKERHUB_TOKEN,
    });
    console.log(`Verified Docker Hub image tag ${process.env.IMAGE_NAME}:${process.env.VERSION_TAG} is absent.`);
    return;
  }
  throw new Error('usage: release.mjs resolve | policy | verify-digest <recorded> <actual> | guard-image');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
