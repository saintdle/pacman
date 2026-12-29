import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const chartDir = process.env.CHART_DIR ? path.resolve(process.env.CHART_DIR) : path.join(repoRoot, 'charts/pacman');

function helmTemplate(release, args = []) {
  return execFileSync('helm', ['template', release, chartDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function renderObjects(release, args = []) {
  const yaml = helmTemplate(release, args);
  const json = execFileSync('yq', ['eval-all', '-o=json', '[.]'], {
    input: yaml,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(json).filter(Boolean);
}

function expectHelmFailure(release, args, pattern) {
  assert.throws(
    () => helmTemplate(release, args),
    (err) => {
      const output = `${err.stderr ?? ''}${err.stdout ?? ''}${err.message ?? ''}`;
      if (pattern) assert.match(output, pattern);
      return true;
    },
  );
}

function findObject(docs, kind, name) {
  return docs.find((d) => d.kind === kind && (!name || d.metadata?.name === name));
}

function envMap(container) {
  return Object.fromEntries((container.env ?? []).map((e) => [e.name, e]));
}

describe('Helm chart: RBAC, split-role isolation, and application probes', () => {
  test('default ClusterRole grants only get on nodes (no pods, list, or watch)', () => {
    const docs = renderObjects('pacman');
    const role = findObject(docs, 'ClusterRole', 'pacman-locator');
    assert.ok(role, 'expected ClusterRole pacman-locator');
    assert.deepEqual(role.rules, [{ apiGroups: [''], resources: ['nodes'], verbs: ['get'] }]);
  });

  test('split-role web sets READINESS_CHECK_UPSTREAMS=true and receives no database credentials', () => {
    const docs = renderObjects('pacman', ['--set', 'roles.enabled=true', '--set', 'database=postgres']);
    const webEnv = envMap(findObject(docs, 'Deployment', 'pacman').spec.template.spec.containers[0]);
    const scoreEnv = envMap(findObject(docs, 'Deployment', 'pacman-score').spec.template.spec.containers[0]);
    const userEnv = envMap(findObject(docs, 'Deployment', 'pacman-user').spec.template.spec.containers[0]);

    assert.equal(webEnv.APP_ROLE?.value, 'web');
    assert.equal(webEnv.DB_TYPE?.value, 'memory');
    assert.equal(webEnv.READINESS_CHECK_UPSTREAMS?.value, 'true');
    assert.equal(webEnv.POSTGRES_PASSWORD, undefined);
    assert.equal(webEnv.MONGO_AUTH_PWD, undefined);

    assert.equal(scoreEnv.DB_TYPE?.value, 'postgres');
    assert.ok(scoreEnv.POSTGRES_PASSWORD?.valueFrom?.secretKeyRef);
    assert.equal(userEnv.DB_TYPE?.value, 'postgres');
    assert.ok(userEnv.POSTGRES_PASSWORD?.valueFrom?.secretKeyRef);
  });

  test('application probes render on web/score/user and honor custom overrides and disable flags', () => {
    const docs = renderObjects('pacman', [
      '--namespace', 'pacman-demo',
      '--set', 'roles.enabled=true',
      '--set', 'simulator.enabled=true',
      '--set', 'roles.score.replicas=2',
    ]);
    for (const name of ['pacman', 'pacman-score', 'pacman-user']) {
      const container = findObject(docs, 'Deployment', name).spec.template.spec.containers[0];
      assert.equal(container.livenessProbe.httpGet.path, '/healthz');
      assert.equal(container.livenessProbe.timeoutSeconds, 5);
      assert.equal(container.livenessProbe.failureThreshold, 6);
      assert.equal(container.readinessProbe.httpGet.path, '/readyz');
      assert.equal(container.readinessProbe.timeoutSeconds, 5);
    }
    assert.equal(findObject(docs, 'Deployment', 'pacman-score').spec.replicas, 2);

    const custom = renderObjects('pacman', [
      '--set', 'probes.liveness.timeoutSeconds=9',
      '--set', 'probes.liveness.failureThreshold=8',
      '--set', 'probes.readiness.periodSeconds=7',
    ]);
    const customContainer = findObject(custom, 'Deployment', 'pacman').spec.template.spec.containers[0];
    assert.equal(customContainer.livenessProbe.timeoutSeconds, 9);
    assert.equal(customContainer.livenessProbe.failureThreshold, 8);
    assert.equal(customContainer.readinessProbe.periodSeconds, 7);

    const disabled = renderObjects('pacman', [
      '--set', 'probes.liveness.enabled=false',
      '--set', 'probes.readiness.enabled=false',
    ]);
    const disabledContainer = findObject(disabled, 'Deployment', 'pacman').spec.template.spec.containers[0];
    assert.equal(disabledContainer.livenessProbe, undefined);
    assert.equal(disabledContainer.readinessProbe, undefined);
  });
});

describe('Helm chart: PostgreSQL migration lifecycle', () => {
  test('install, upgrade, fullnameOverride, long release name, and disabled migration behave as expected', () => {
    const install = renderObjects('pacman', ['--namespace', 'pacman-demo', '--set', 'database=postgres', '--set', 'image.tag=review-a']);
    const upgradeA = renderObjects('pacman', ['--namespace', 'pacman-demo', '--is-upgrade', '--set', 'database=postgres', '--set', 'image.tag=review-a']);
    const upgradeB = renderObjects('pacman', ['--namespace', 'pacman-demo', '--is-upgrade', '--set', 'database=postgres', '--set', 'image.tag=review-b']);

    const svc = findObject(install, 'Service', 'pacman-postgres');
    assert.equal(svc.metadata.annotations?.['helm.sh/hook'], undefined);

    const job = findObject(install, 'Job', 'pacman-postgres-migrate');
    assert.equal(job.metadata.annotations['helm.sh/hook'], 'post-install,post-upgrade');
    assert.equal(job.metadata.annotations['helm.sh/hook-delete-policy'], 'before-hook-creation,hook-succeeded');
    assert.equal(job.spec.ttlSecondsAfterFinished, 600);
    assert.equal(job.metadata.labels['app.kubernetes.io/component'], 'migrate');
    assert.equal(envMap(job.spec.template.spec.initContainers[0]).POSTGRES_HOST.value, 'pacman-postgres');

    const jobA = findObject(upgradeA, 'Job');
    const jobB = findObject(upgradeB, 'Job');
    assert.equal(jobA.metadata.name, jobB.metadata.name);
    assert.notEqual(
      jobA.spec.template.spec.containers.find((c) => c.name === 'migrate').image,
      jobB.spec.template.spec.containers.find((c) => c.name === 'migrate').image,
    );

    const renamed = renderObjects('pacman', ['--namespace', 'pacman-demo', '--is-upgrade', '--set', 'database=postgres', '--set', 'fullnameOverride=custom-pg']);
    assert.ok(findObject(renamed, 'Service', 'custom-pg-postgres'));
    const renamedJob = findObject(renamed, 'Job', 'custom-pg-postgres-migrate');
    assert.equal(envMap(renamedJob.spec.template.spec.containers.find((c) => c.name === 'migrate')).POSTGRES_HOST.value, 'custom-pg-postgres');

    const longRelease = 'r'.repeat(53);
    const longDocs = renderObjects(longRelease, ['--namespace', 'pacman-demo', '--set', 'database=postgres']);
    const longJob = findObject(longDocs, 'Job');
    assert.ok(longJob.metadata.name.length <= 63 && longJob.metadata.name.endsWith('-migrate'));
    assert.equal(longJob.metadata.labels['app.kubernetes.io/instance'], longRelease);

    const disabled = renderObjects('disabled', ['--set', 'database=postgres', '--set', 'postgres.migration.enabled=false']);
    assert.equal(findObject(disabled, 'Job'), undefined);
  });
});

describe('Helm chart: fault-demo, OpenShift, and optional Cilium/Tetragon/ServiceMonitor contracts', () => {
  test('default render omits demo token and optional CRD resources, and NOTES.txt uses node healthcheck', () => {
    const docs = renderObjects('defaults');
    const webEnv = envMap(findObject(docs, 'Deployment', 'defaults-pacman').spec.template.spec.containers[0]);
    assert.equal(webEnv.DEMO_TOKEN, undefined);
    assert.equal(webEnv.DEMO_TOKEN_HEADER.value, 'x-demo-token');
    for (const kind of ['ServiceMonitor', 'CiliumNetworkPolicy', 'TracingPolicyNamespaced']) {
      assert.equal(findObject(docs, kind), undefined, `default render must not include ${kind}`);
    }
    const notes = readFileSync(path.join(chartDir, 'templates/NOTES.txt'), 'utf8');
    assert.ok(!notes.includes('wget') && notes.includes('-- node -e'));
  });

  test('schema and template validation reject invalid configurations', () => {
    expectHelmFailure('bad-field', ['--set', 'demo.unknownField=true']);
    expectHelmFailure('bad-header', ['--set-string', 'demo.tokenHeader=bad header'], /demo\.tokenHeader/);
    expectHelmFailure('bad-users', ['--set', 'simulator.users=101']);
    expectHelmFailure('missing-secret', ['--set', 'demo.enabled=true']);
    expectHelmFailure('bad-db', ['--set', 'database=sqlite']);
  });

  test('manual Tetragon demo works without requiring simulator.securityProbes', () => {
    const docs = renderObjects('manual-tetra', [
      '-n', 'pacman-demo',
      '--set', 'demo.enabled=true',
      '--set', 'demo.existingTokenSecret=pacman-demo-token',
      '--set', 'demo.fileProbeEnabled=true',
      '--set', 'tetragon.enabled=true',
      '--set', 'tetragon.fileProbeMode=observe',
    ]);
    assert.ok(findObject(docs, 'TracingPolicyNamespaced', 'manual-tetra-pacman-file-probe'));
    assert.equal(findObject(docs, 'TracingPolicyNamespaced', 'manual-tetra-pacman-exec-probe'), undefined);
  });

  test('full fault/probe/Cilium/Tetragon/ServiceMonitor/OpenShift renders and validation rules pass', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'pacman-chart-test-'));
    try {
      const valuesFile = path.join(tmp, 'values.yaml');
      writeFileSync(valuesFile, `
roles:
  enabled: true
simulator:
  enabled: true
  faults:
    enabled: true
    seed: 7
    durationSeconds: 60
    rules:
      - operations: [scoreWrite]
        targetRole: score
        errorRate: 0.2
        errorStatus: 503
        delayRate: 0.3
        delayMs: { min: 10, max: 500 }
  securityProbes:
    enabled: true
    seed: 8
    durationSeconds: 60
    operations:
      - { operation: fileProbe, ratePerSecond: 1, maxCount: 2 }
      - { operation: execProbe, ratePerSecond: 0.5, maxCount: 2 }
demo:
  enabled: true
  existingTokenSecret: pacman-demo-token
  tokenHeader: X-Demo_Token.2
  fileProbeEnabled: true
  execProbeEnabled: true
serviceMonitor:
  enabled: true
  interval: 15s
  labels:
    monitoring-stack: pacman-demo
ciliumNetworkPolicy:
  enabled: true
  denyScoreWrites: false
  monitoringNamespace: observability
tetragon:
  enabled: true
  fileProbeMode: observe
  execProbeMode: observe
`);
      const docs = renderObjects('observe', ['-n', 'pacman-demo', '-f', valuesFile]);
      const deployments = docs.filter((d) => d.kind === 'Deployment' && !d.metadata.name.endsWith('-mongo'));
      assert.equal(deployments.length, 4);
      for (const dep of deployments) {
        const env = envMap(dep.spec.template.spec.containers[0]);
        assert.equal(env.DEMO_TOKEN_HEADER.value, 'X-Demo_Token.2');
        assert.equal(env.DEMO_TOKEN.valueFrom.secretKeyRef.key, 'token');
        assert.ok(dep.spec.template.metadata.annotations['checksum/pacman-demo']);
      }

      // Rollout checksum changes with secret identity and config
      const baseChecksum = findObject(docs, 'Deployment', 'observe-pacman').spec.template.metadata.annotations['checksum/pacman-demo'];
      const secretChanged = renderObjects('observe', ['-n', 'pacman-demo', '-f', valuesFile, '--set', 'demo.existingTokenSecret=other-secret']);
      const seedChanged = renderObjects('observe', ['-n', 'pacman-demo', '-f', valuesFile, '--set', 'simulator.faults.seed=9']);
      assert.notEqual(baseChecksum, findObject(secretChanged, 'Deployment', 'observe-pacman').spec.template.metadata.annotations['checksum/pacman-demo']);
      assert.notEqual(baseChecksum, findObject(seedChanged, 'Deployment', 'observe-pacman').spec.template.metadata.annotations['checksum/pacman-demo']);

      // Cilium L7 policy: query-aware score read + readyz + score write
      const cnp = findObject(docs, 'CiliumNetworkPolicy');
      const httpRules = cnp.spec.ingress[0].toPorts[0].rules.http;
      const readRule = httpRules.find((r) => r.path.includes('/internal/score/read'));
      const readRegex = new RegExp(readRule.path);
      assert.ok(readRegex.test('/internal/score/read'));
      assert.ok(readRegex.test('/internal/score/read?page=2&pageSize=10&includeSimulated=false'));
      assert.ok(!readRegex.test('/internal/score/readiness'));
      assert.ok(httpRules.some((r) => r.method === 'GET' && r.path === '^/readyz$'));
      assert.ok(httpRules.some((r) => r.method === 'POST' && r.path === '^/internal/score/write$'));

      // Enforce mode + denyScoreWrites
      const enforce = renderObjects('enforce', [
        '-n', 'pacman-demo', '-f', valuesFile,
        '--set', 'ciliumNetworkPolicy.denyScoreWrites=true',
        '--set', 'tetragon.fileProbeMode=enforce',
        '--set', 'tetragon.execProbeMode=enforce',
      ]);
      const enforceCnpRules = findObject(enforce, 'CiliumNetworkPolicy').spec.ingress[0].toPorts[0].rules.http;
      assert.equal(enforceCnpRules.some((r) => r.method === 'POST'), false);
      const filePolicy = findObject(enforce, 'TracingPolicyNamespaced', 'enforce-pacman-file-probe');
      const execPolicy = findObject(enforce, 'TracingPolicyNamespaced', 'enforce-pacman-exec-probe');
      assert.deepEqual(filePolicy.spec.kprobes[0].selectors[0].matchActions[0], { action: 'Override', argError: -13 });
      assert.deepEqual(execPolicy.spec.kprobes[0].selectors[0].matchActions[0], { action: 'Sigkill' });

      // Cross-field failures
      expectHelmFailure('bad-role', ['-f', valuesFile, '--set', 'simulator.faults.rules[0].targetRole=user']);
      expectHelmFailure('no-roles', ['-f', valuesFile, '--set', 'roles.enabled=false']);
      expectHelmFailure('bad-delay', ['-f', valuesFile, '--set', 'simulator.faults.rules[0].delayMs.min=900', '--set', 'simulator.faults.rules[0].delayMs.max=10']);
      expectHelmFailure('enforce-off', ['-f', valuesFile, '--set', 'tetragon.enabled=false', '--set', 'tetragon.fileProbeMode=enforce']);

      // OpenShift drops fixed IDs
      const openshiftYaml = helmTemplate('openshift', ['--set', 'roles.enabled=true', '--set', 'simulator.enabled=true', '--api-versions', 'security.openshift.io/v1']);
      assert.doesNotMatch(openshiftYaml, /^\s*(runAsUser|runAsGroup|fsGroup):/m);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
