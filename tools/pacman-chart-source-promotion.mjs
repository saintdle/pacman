import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

function fail(message) {
  throw new Error(message);
}

function parseVersion(value, source) {
  const match = typeof value === 'string' ? versionPattern.exec(value) : null;
  if (!match) fail(`${source} must use canonical MAJOR.MINOR.PATCH format`);
  return match.slice(1).map(Number);
}

function compareVersions(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function formatVersion(version) {
  return version.join('.');
}

function patchVersion(version) {
  return [version[0], version[1], version[2] + 1];
}

export function resolveNextChartVersion(appVersionValue, currentChartVersionValue, releasedTags = []) {
  const appVersion = parseVersion(appVersionValue, 'app version');
  const currentChartVersion = parseVersion(currentChartVersionValue, 'current chart version');
  let candidate = compareVersions(appVersion, currentChartVersion) > 0 ? appVersion : patchVersion(currentChartVersion);
  while (releasedTags.includes(`pacman-${formatVersion(candidate)}`)) candidate = patchVersion(candidate);
  if (compareVersions(candidate, currentChartVersion) <= 0) fail('resolved chart version must be newer than the current chart version');
  return formatVersion(candidate);
}

export function planChartSourcePromotion({
  mode = 'reconcile',
  appVersion,
  imageDigest,
  currentAppVersion,
  currentImageDigest,
  currentChartVersion,
  releasedTags = [],
}) {
  if (!['reconcile', 'rollback'].includes(mode)) fail('unsupported promotion mode');
  const app = parseVersion(appVersion, 'app version');
  const currentApp = parseVersion(currentAppVersion, 'current app version');
  if (!digestPattern.test(imageDigest ?? '') || !digestPattern.test(currentImageDigest ?? '')) fail('image digests must be SHA-256 digests');
  const comparison = compareVersions(app, currentApp);

  if (mode === 'rollback') {
    if (comparison >= 0) fail('rollback target must be older than the current app version');
    return {
      promotion: 'update',
      reason: 'explicit-rollback',
      chartVersion: resolveNextChartVersion(appVersion, currentChartVersion, releasedTags),
    };
  }

  if (comparison < 0) return { promotion: 'noop', reason: 'older-app-release' };
  if (comparison === 0) {
    if (imageDigest !== currentImageDigest) fail('same app version has a conflicting image digest');
    return { promotion: 'noop', reason: 'already-promoted' };
  }
  return {
    promotion: 'update',
    reason: 'newer-app-release',
    chartVersion: resolveNextChartVersion(appVersion, currentChartVersion, releasedTags),
  };
}

function replaceOne(text, expression, value, name) {
  const matches = text.match(expression);
  if (!matches || matches.length !== 1) fail(`${name} must appear exactly once in chart metadata`);
  return text.replace(expression, (line) => line.replace(/(:\s*)(?:(["'])(.*?)\2|([^\s#]+))/, (_match, separator, quote, _quoted, _bare) => {
    const wrapper = quote ?? '';
    return `${separator}${wrapper}${value}${wrapper}`;
  }));
}

export function promoteChartSourceMetadata(chartYaml, valuesYaml, { appVersion, chartVersion, imageDigest }) {
  parseVersion(appVersion, 'app version');
  parseVersion(chartVersion, 'chart version');
  if (!digestPattern.test(imageDigest ?? '')) fail('image digest must be a SHA-256 digest');
  const nextChart = replaceOne(chartYaml, /^version:\s*(?:"[^"]*"|'[^']*'|[^\s#]+).*$/gm, chartVersion, 'chart version');
  const nextApp = replaceOne(nextChart, /^appVersion:\s*(?:"[^"]*"|'[^']*'|[^\s#]+).*$/gm, appVersion, 'app version');
  const nextValues = replaceOne(valuesYaml, /^\s+digest:\s*(?:"[^"]*"|'[^']*'|[^\s#]+).*$/gm, imageDigest, 'image digest');
  return { chartYaml: nextApp, valuesYaml: nextValues };
}

export function readChartSourceMetadata(chartPath, valuesPath) {
  const chartYaml = readFileSync(chartPath, 'utf8');
  const valuesYaml = readFileSync(valuesPath, 'utf8');
  const chartVersion = chartYaml.match(/^version:\s*(\S+)/m)?.[1]?.replace(/^['"]|['"]$/g, '');
  const appVersion = chartYaml.match(/^appVersion:\s*['"]?(\S+?)['"]?\s*$/m)?.[1];
  const imageRepository = valuesYaml.match(/^\s+repository:\s*['"]?([^\s'"#]+)['"]?\s*$/m)?.[1];
  const imageDigest = valuesYaml.match(/^\s+digest:\s*['"]?(sha256:[a-f0-9]{64})['"]?\s*$/m)?.[1];
  return { chartYaml, valuesYaml, chartVersion, appVersion, imageRepository, imageDigest };
}

function updatePacmanContainerImages(text, image, expectedContainers, name) {
  let activeContainer = null;
  const updatedContainers = [];
  const next = text.split(/(?<=\n)/).map((line) => {
    if (line.trim() === '---') activeContainer = null;
    const container = /^\s*-\s+name:\s*([^\s#]+)/.exec(line);
    if (container) activeContainer = container[1];
    if (!expectedContainers.includes(activeContainer)) return line;
    const imageLine = /^(\s*image:\s*)\S+(\s*)$/.exec(line.replace(/\n$/, ''));
    if (!imageLine) return line;
    updatedContainers.push(activeContainer);
    return `${imageLine[1]}${image}${imageLine[2]}${line.endsWith('\n') ? '\n' : ''}`;
  }).join('');
  if (JSON.stringify([...updatedContainers].sort()) !== JSON.stringify([...expectedContainers].sort())) fail(`${name} must contain Pac-Man images in containers ${expectedContainers.join(', ')}; found ${updatedContainers.join(', ')}`);
  return next;
}

export function applyChartSourcePromotion({ chartPath, valuesPath, appVersion, chartVersion, imageDigest, consumerPaths = {} }) {
  const current = readChartSourceMetadata(chartPath, valuesPath);
  const next = promoteChartSourceMetadata(current.chartYaml, current.valuesYaml, { appVersion, chartVersion, imageDigest });
  const imageRepository = next.valuesYaml.match(/^\s+repository:\s*['"]?([^\s'"#]+)['"]?\s*$/m)?.[1];
  if (!imageRepository || !/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)+$/.test(imageRepository)) fail('chart image repository is invalid');
  const image = `${imageRepository}@${imageDigest}`;
  const multiRolePath = consumerPaths.multiRolePath ?? 'k8s/examples/multi-role-deployment.yaml';
  const postgresPath = consumerPaths.postgresPath ?? 'k8s/examples/postgres-example.yaml';
  const nextMultiRole = updatePacmanContainerImages(readFileSync(multiRolePath, 'utf8'), image, ['pacman', 'pacman', 'pacman'], multiRolePath);
  const nextPostgres = updatePacmanContainerImages(readFileSync(postgresPath, 'utf8'), image, ['migrate', 'pacman'], postgresPath);
  writeFileSync(chartPath, next.chartYaml);
  writeFileSync(valuesPath, next.valuesYaml);
  writeFileSync(multiRolePath, nextMultiRole);
  writeFileSync(postgresPath, nextPostgres);
  return next;
}

async function main() {
  const [command, chartPath, valuesPath] = process.argv.slice(2);
  if (command === 'read') {
    const state = readChartSourceMetadata(chartPath, valuesPath);
    console.log(`chart_version=${state.chartVersion}`);
    console.log(`app_version=${state.appVersion}`);
    console.log(`image_digest=${state.imageDigest}`);
    return;
  }
  if (command === 'plan') {
    const plan = planChartSourcePromotion({
      mode: process.env.PROMOTION_MODE || 'reconcile',
      appVersion: process.env.APP_VERSION,
      imageDigest: process.env.IMAGE_DIGEST,
      currentAppVersion: process.env.CURRENT_APP_VERSION,
      currentImageDigest: process.env.CURRENT_IMAGE_DIGEST,
      currentChartVersion: process.env.CURRENT_CHART_VERSION,
      releasedTags: process.env.RELEASED_CHART_TAGS?.split(/[\s,]+/).filter(Boolean) ?? [],
    });
    console.log(`action=${plan.promotion}`);
    console.log(`reason=${plan.reason}`);
    if (plan.chartVersion) console.log(`chart_version=${plan.chartVersion}`);
    return;
  }
  if (command === 'apply') {
    applyChartSourcePromotion({
      chartPath,
      valuesPath,
      appVersion: process.env.APP_VERSION,
      chartVersion: process.env.CHART_VERSION,
      imageDigest: process.env.IMAGE_DIGEST,
    });
    return;
  }
  fail('usage: pacman-chart-source-promotion.mjs read <Chart.yaml> <values.yaml> | plan | apply <Chart.yaml> <values.yaml>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
