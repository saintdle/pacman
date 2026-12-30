import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const KIND_IMAGE = 'kindest/node:v1.31.4';
const LOCAL_PATH_URL = 'https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.31/deploy/local-path-storage.yaml';

const [chartArg, repoArg, database] = process.argv.slice(2);
if (!chartArg || !repoArg || !['mongo', 'postgres'].includes(database)) {
  console.error('usage: node tools/check-pacman-lifecycle.mjs <chart-dir> <repo-dir> <mongo|postgres>');
  process.exit(1);
}

const chartDir = path.resolve(chartArg);
const repoDir = path.resolve(repoArg);
const tmpDir = mkdtempSync(path.join(tmpdir(), `pacman-lifecycle-${database}-`));
const kubeconfig = path.join(tmpDir, 'kubeconfig');
const clusterName = `pacman-chart-${database}-${process.pid}`;
const candidateSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const imageTag = `lifecycle-${candidateSha.slice(0, 12)}-${process.pid}`;
const image = `docker.io/library/pacman:${imageTag}`;
const identityScript = path.join(repoDir, 'tools/check-kubernetes-image-identity.js');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();
}

function kubectl(args) {
  return run('kubectl', ['--kubeconfig', kubeconfig, ...args]);
}

function helm(args) {
  return run('helm', ['--kubeconfig', kubeconfig, ...args]);
}

function secretFingerprint(namespace, secretName) {
  const data = kubectl(['-n', namespace, 'get', 'secret', secretName, '-o', 'jsonpath={.data}']);
  return createHash('sha256').update(data).digest('hex');
}

function resourceUid(kind, namespace, name) {
  return kubectl(['-n', namespace, 'get', kind, name, '-o', 'jsonpath={.metadata.uid}']);
}

function waitForOwnedPodDeletion(namespace, release, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    const remaining = kubectl(['-n', namespace, 'get', 'pods', '-l', `app.kubernetes.io/instance=${release}`, '-o', 'name']);
    if (!remaining) return;
    Atomics.wait(sleepBuf, 0, 0, 1000);
  }
}

function assertWorkloads(namespace, release, roleMode, loadedDigest) {
  const fullname = `${release}-pacman`;
  const deployments = roleMode === 'split'
    ? [`${fullname}-${database}`, `${fullname}-score`, `${fullname}-user`, fullname]
    : [`${fullname}-${database}`, fullname];
  for (const dep of deployments) {
    kubectl(['-n', namespace, 'rollout', 'status', `deployment/${dep}`, '--timeout=180s']);
  }

  const roles = roleMode === 'split'
    ? [['score', 'score'], ['user', 'user'], ['frontend', 'web']]
    : [['frontend', 'web']];
  for (const [component, role] of roles) {
    run(process.execPath, [
      identityScript, 'role',
      '--kubeconfig', kubeconfig,
      '--namespace', namespace,
      '--selector', `app.kubernetes.io/instance=${release},app.kubernetes.io/component=${component}`,
      '--role', role,
      '--image', image,
      '--image-id', loadedDigest,
      '--revision', candidateSha,
    ]);
  }
}

function assertMigrations(namespace, fullname) {
  const out = kubectl([
    '-n', namespace, 'exec', `deployment/${fullname}-postgres`, '--', '/bin/sh', '-ec',
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -XAt -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT version FROM schema_migrations ORDER BY version"',
  ]);
  if (out !== '0001_init.sql\n0002_live_stats_name.sql') {
    throw new Error(`Unexpected PostgreSQL migration state:\n${out}`);
  }
}

function databaseSentinel(namespace, fullname, verify) {
  if (database === 'mongo') {
    const js = verify
      ? 'if (db.lifecycle_sentinel.countDocuments({_id:"ci-persisted",value:"retained"}) !== 1) quit(1);'
      : 'db.lifecycle_sentinel.updateOne({_id:"ci-persisted"},{$set:{value:"retained"}},{upsert:true});';
    kubectl([
      '-n', namespace, 'exec', `deployment/${fullname}-mongo`, '--', '/bin/sh', '-ec',
      'mongosh --quiet --username "$APP_DB_USER" --password "$APP_DB_PWD" --authenticationDatabase "$APP_DB_NAME" "$APP_DB_NAME" --eval "$1"',
      'sh', js,
    ]);
    return;
  }
  const sql = verify
    ? "SELECT CASE WHEN COUNT(*) = 1 AND MAX(score) = 9001 THEN 'ok' ELSE 'bad' END FROM highscores WHERE id = '00000000-0000-4000-8000-000000000001'"
    : "INSERT INTO highscores (id, name, score) VALUES ('00000000-0000-4000-8000-000000000001', 'chart-lifecycle', 9001) ON CONFLICT (id) DO UPDATE SET score = EXCLUDED.score";
  const out = kubectl([
    '-n', namespace, 'exec', `deployment/${fullname}-postgres`, '--', '/bin/sh', '-ec',
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -XAt -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
    'sh', sql,
  ]);
  if (verify && out !== 'ok') throw new Error(`PostgreSQL sentinel check failed: ${out}`);
}

function writeValues(mode, phase) {
  const suffix = phase === 'install' ? '' : `-${phase}`;
  const filePath = path.join(tmpDir, `values-${mode}-${phase}.yaml`);
  writeFileSync(filePath, `database: ${database}
image:
  repository: docker.io/library/pacman
  digest: ""
  tag: "${imageTag}"
  pullPolicy: IfNotPresent
service:
  type: ClusterIP
roles:
  enabled: ${mode === 'split'}
  score: { replicas: 1 }
  user: { replicas: 1 }
podAnnotations:
  lifecycle-check: ${phase}
mongo:
  auth:
    rootUsername: ci-root${suffix}
    rootPassword: ci-root-pass${suffix}
    databaseName: pacman
    databaseUser: ci-pacman${suffix}
    databasePassword: ci-pacman-pass${suffix}
  persistence: { enabled: true, storageClass: local-path }
postgres:
  auth:
    username: ci-pacman${suffix}
    password: ci-pacman-pass${suffix}
    database: pacman
  persistence: { enabled: true, storageClass: local-path }
  migration: { enabled: true }
`);
  return filePath;
}

let activeNamespace = null;

function dumpDiagnostics(namespace) {
  const sections = [
    ['Nodes', ['get', 'nodes', '-o', 'wide']],
    ['Storage provisioner', ['-n', 'local-path-storage', 'get', 'pods', '-o', 'wide']],
    ['StorageClass and PVs', ['get', 'storageclass,pv', '-o', 'wide']],
  ];
  if (namespace) {
    sections.push(
      [`Namespace ${namespace} resources`, ['-n', namespace, 'get', 'all,pvc,jobs', '-o', 'wide']],
      [`Namespace ${namespace} events`, ['-n', namespace, 'get', 'events', '--sort-by=.lastTimestamp']],
      [`Namespace ${namespace} pod descriptions`, ['-n', namespace, 'describe', 'pods']],
    );
  }
  for (const [title, args] of sections) {
    try {
      console.error(`\n=== ${title} ===\n${kubectl(args)}`);
    } catch { /* best-effort diagnostics */ }
  }
  if (!namespace) return;
  try {
    const podsJson = JSON.parse(kubectl(['-n', namespace, 'get', 'pods', '-o', 'json']));
    for (const pod of podsJson.items ?? []) {
      const podName = pod.metadata?.name;
      if (!podName) continue;
      for (const container of [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])]) {
        try {
          const logs = kubectl(['-n', namespace, 'logs', podName, '-c', container.name, '--tail=100']);
          console.error(`\n=== Logs ${podName}/${container.name} ===\n${logs}`);
        } catch { /* container may not have started */ }
      }
    }
  } catch { /* best-effort diagnostics */ }
}

function runMode(roleMode, loadedDigest) {
  const release = `pcl-${database}-${roleMode}`;
  const namespace = release;
  activeNamespace = namespace;
  const fullname = `${release}-pacman`;
  const secretName = `${fullname}-${database}`;
  const pvcName = `${fullname}-${database}`;

  kubectl(['create', 'namespace', namespace]);

  // 1. Install
  helm(['upgrade', '--install', release, chartDir, '-n', namespace, '-f', writeValues(roleMode, 'install'), '--wait', '--timeout', '6m']);
  assertWorkloads(namespace, release, roleMode, loadedDigest);
  if (database === 'postgres') assertMigrations(namespace, fullname);
  databaseSentinel(namespace, fullname, false);

  const secretBefore = secretFingerprint(namespace, secretName);
  const pvcUid = resourceUid('pvc', namespace, pvcName);
  const secretUid = resourceUid('secret', namespace, secretName);

  // 2. Upgrade with rotated values (credentials and data must survive)
  helm(['upgrade', release, chartDir, '-n', namespace, '-f', writeValues(roleMode, 'upgrade'), '--wait', '--timeout', '6m']);
  assertWorkloads(namespace, release, roleMode, loadedDigest);
  if (secretFingerprint(namespace, secretName) !== secretBefore) {
    throw new Error(`${database} credentials mutated during Helm upgrade`);
  }
  if (database === 'postgres') assertMigrations(namespace, fullname);
  databaseSentinel(namespace, fullname, true);

  // 3. Uninstall (PVC and Secret must be retained; workloads and RBAC removed)
  helm(['uninstall', release, '-n', namespace, '--wait', '--timeout', '2m']);
  // helm uninstall --wait waits for Deployments, not asynchronous pod termination.
  waitForOwnedPodDeletion(namespace, release);
  for (const kind of ['deployments', 'services', 'pods', 'configmaps', 'jobs', 'serviceaccounts']) {
    const remaining = kubectl(['-n', namespace, 'get', kind, '-l', `app.kubernetes.io/instance=${release}`, '-o', 'name']);
    if (remaining) throw new Error(`Owned ${kind} remained after uninstall: ${remaining}`);
  }
  const rbacRemaining = kubectl(['get', 'clusterroles,clusterrolebindings', '-l', `app.kubernetes.io/instance=${release}`, '-o', 'name']);
  if (rbacRemaining) throw new Error(`Cluster RBAC remained after uninstall: ${rbacRemaining}`);
  if (resourceUid('pvc', namespace, pvcName) !== pvcUid || resourceUid('secret', namespace, secretName) !== secretUid) {
    throw new Error(`${database} PVC or Secret identity changed during uninstall`);
  }

  // 4. Reinstall (must reuse retained PVC & Secret and keep existing data)
  helm(['upgrade', '--install', release, chartDir, '-n', namespace, '-f', writeValues(roleMode, 'reinstall'), '--wait', '--timeout', '6m']);
  assertWorkloads(namespace, release, roleMode, loadedDigest);
  if (resourceUid('pvc', namespace, pvcName) !== pvcUid
    || resourceUid('secret', namespace, secretName) !== secretUid
    || secretFingerprint(namespace, secretName) !== secretBefore) {
    throw new Error(`${database} PVC or Secret was not preserved across reinstall`);
  }
  if (database === 'postgres') assertMigrations(namespace, fullname);
  databaseSentinel(namespace, fullname, true);

  kubectl(['delete', 'namespace', namespace, '--wait=true', '--timeout=2m']);
  activeNamespace = null;
  console.log(`${database}/${roleMode}: install, upgrade, uninstall, reinstall, credentials, and data checks passed`);
}

const platform = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;

try {
  run('docker', [
    'build',
    '--platform', platform,
    '--provenance=false',
    '--sbom=false',
    '-f', path.join(repoDir, 'docker/Dockerfile'),
    '--build-arg', `COMMIT_SHA=${candidateSha}`,
    '-t', image,
    repoDir,
  ]);
  const builtImageId = run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]);
  const builtRevision = run('docker', ['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', image]);
  if (builtRevision !== candidateSha) {
    throw new Error(`Built image revision ${builtRevision} does not match source ${candidateSha}`);
  }

  run('kind', ['create', 'cluster', '--name', clusterName, '--image', KIND_IMAGE, '--wait', '120s', '--kubeconfig', kubeconfig]);
  run('kind', ['load', 'docker-image', image, '--name', clusterName]);

  const criJson = JSON.parse(run('docker', ['exec', `${clusterName}-control-plane`, 'crictl', 'inspecti', image]));
  const status = criJson.status ?? {};
  const loadedDigests = status.repoDigests ?? [];
  const loadedDigest = loadedDigests[0];
  if (!loadedDigest) throw new Error('Kind CRI did not report a loaded candidate image digest');
  const digestIds = loadedDigests.filter((d) => d.includes('@')).map((d) => d.split('@')[1]);
  if (status.id !== builtImageId && !digestIds.includes(builtImageId)) {
    throw new Error(`Kind CRI image ID ${status.id} / digests ${digestIds.join(',')} do not match built Docker image ID ${builtImageId}`);
  }
  if (!(status.repoTags ?? []).includes(image)) {
    throw new Error(`Kind did not load candidate image tag ${image}`);
  }

  kubectl(['apply', '-f', LOCAL_PATH_URL]);
  kubectl(['patch', 'storageclass', 'local-path', '-p', '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}']);
  kubectl(['-n', 'local-path-storage', 'rollout', 'status', 'deployment/local-path-provisioner', '--timeout=120s']);

  runMode('default', loadedDigest);
  runMode('split', loadedDigest);
  console.log(`Pac-Man ${database} chart lifecycle passed for default and split roles (${candidateSha})`);
} catch (err) {
  dumpDiagnostics(activeNamespace);
  throw err;
} finally {
  try { run('kind', ['delete', 'cluster', '--name', clusterName, '--kubeconfig', kubeconfig]); } catch { /* ignore */ }
  rmSync(tmpDir, { recursive: true, force: true });
}
