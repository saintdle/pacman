import { Router } from 'express';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { logger } from '../logger.js';

const REQUEST_TIMEOUT_MS = 1500;
const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const UNKNOWN_CACHE_TTL_MS = 30 * 1000;

let cachedCloud = null;
let cacheExpiresAt = 0;

function request(client, options, { body } = {}) {
  return new Promise((resolve, reject) => {
    const req = client.request(options, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`status ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(chunks.join('')));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}

async function getAWS() {
  let headers;
  try {
    const token = await request(http, {
      hostname: '169.254.169.254',
      port: 80,
      path: '/latest/api/token',
      method: 'PUT',
      timeout: REQUEST_TIMEOUT_MS,
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' },
    });
    headers = { 'X-aws-ec2-metadata-token': token };
  } catch {
    headers = {};
  }
  const text = await request(http, {
    hostname: '169.254.169.254',
    port: 80,
    path: '/latest/meta-data/placement/availability-zone',
    method: 'GET',
    timeout: REQUEST_TIMEOUT_MS,
    headers,
  });
  const parts = text.split('/');
  return { cloud: 'AWS', zone: parts[parts.length - 1].toLowerCase() };
}

async function getAzure() {
  const text = await request(http, {
    hostname: '169.254.169.254',
    port: 80,
    path: '/metadata/instance/compute/location?api-version=2017-04-02&format=text',
    method: 'GET',
    timeout: REQUEST_TIMEOUT_MS,
    headers: { Metadata: 'true' },
  });
  return { cloud: 'Azure', zone: text.toLowerCase() };
}

async function getGCP() {
  const text = await request(http, {
    hostname: 'metadata.google.internal',
    port: 80,
    path: '/computeMetadata/v1/instance/zone',
    method: 'GET',
    timeout: REQUEST_TIMEOUT_MS,
    headers: { 'Metadata-Flavor': 'Google' },
  });
  const parts = text.split('/');
  return { cloud: 'GCP', zone: parts[parts.length - 1].toLowerCase() };
}

async function getOpenStack() {
  const text = await request(http, {
    hostname: '169.254.169.254',
    port: 80,
    path: '/openstack/latest/meta_data.json',
    method: 'GET',
    timeout: REQUEST_TIMEOUT_MS,
  });
  const meta = JSON.parse(text);
  let cloud = 'OpenStack';
  if (meta.meta?.clusterid) cloud += ` - ${meta.meta.clusterid.split('.')[0]}`;
  return { cloud, zone: meta.availability_zone ?? 'unknown' };
}

async function k8sGet(path, credentials) {
  const text = await request(https, {
    host: 'kubernetes.default.svc',
    port: 443,
    path,
    method: 'GET',
    timeout: REQUEST_TIMEOUT_MS,
    ca: credentials.ca,
    headers: { Authorization: `Bearer ${credentials.token.trim()}` },
  });
  return JSON.parse(text);
}

async function getK8sCredentials() {
  const [token, ca] = await Promise.all([
    readFile(`${SERVICE_ACCOUNT_DIR}/token`, 'utf8'),
    readFile(`${SERVICE_ACCOUNT_DIR}/ca.crt`),
  ]);
  return { token, ca };
}

async function getK8s() {
  if (process.env.CLOUD_PROVIDER || process.env.CLOUD_ZONE) {
    return {
      cloud: process.env.CLOUD_PROVIDER || 'kubernetes',
      zone: process.env.CLOUD_ZONE || 'unknown',
    };
  }
  const nodeName = process.env.MY_NODE_NAME;
  if (!nodeName) throw new Error('MY_NODE_NAME not set');
  const credentials = await getK8sCredentials();
  const meta = await k8sGet(`/api/v1/nodes/${nodeName}`, credentials);
  const providerID = meta.spec?.providerID ?? '';
  const zone =
    meta.metadata?.labels?.['topology.kubernetes.io/zone'] ??
    meta.metadata?.labels?.['failure-domain.beta.kubernetes.io/zone'] ??
    'unknown';
  const cloud = providerID.split(':')[0] || 'kubernetes';
  return { cloud, zone };
}

async function detectCloud() {
  const now = Date.now();
  if (cachedCloud && now < cacheExpiresAt) return cachedCloud;

  // ponytail: if pods migrate across zones dynamically, reduce TTL or inject zone via downward API/env.
  const probes = [getK8s, getAWS, getAzure, getGCP, getOpenStack];
  for (const probe of probes) {
    try {
      const result = await probe();
      cachedCloud = result;
      cacheExpiresAt = now + METADATA_CACHE_TTL_MS;
      return result;
    } catch (err) {
      logger.debug({ probe: probe.name, err: err.message }, 'cloud probe failed');
    }
  }
  cachedCloud = { cloud: 'unknown', zone: 'unknown' };
  cacheExpiresAt = now + UNKNOWN_CACHE_TTL_MS;
  return cachedCloud;
}

export function locationRouter() {
  const router = Router();

  router.get('/metadata', async (_req, res, next) => {
    try {
      const { cloud, zone } = await detectCloud();
      res.json({ cloud, zone, host: process.env.HOSTNAME || os.hostname() });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default locationRouter;
