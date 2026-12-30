import { MongoClient, ObjectId } from 'mongodb';
import { DatabaseAdapter } from './adapter.js';
import { logger } from '../logger.js';

function buildUrl(cfg) {
  const host = cfg.MONGO_NAMESPACE_SERVICE_HOST || cfg.MONGO_SERVICE_HOST;
  const hosts = host
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
    .map((h) => `${h}:${cfg.MY_MONGO_PORT}`)
    .join(',');
  const auth =
    cfg.MONGO_AUTH_USER && cfg.MONGO_AUTH_PWD
      ? `${encodeURIComponent(cfg.MONGO_AUTH_USER)}:${encodeURIComponent(cfg.MONGO_AUTH_PWD)}@`
      : '';
  return `mongodb://${auth}${hosts}/${cfg.MONGO_DATABASE}`;
}

function buildOptions(cfg) {
  const options = {
    readPreference: 'secondaryPreferred',
    maxPoolSize: cfg.MONGO_MAX_POOL_SIZE ?? 10,
    minPoolSize: cfg.MONGO_MIN_POOL_SIZE ?? 0,
    connectTimeoutMS: cfg.MONGO_CONNECT_TIMEOUT_MS ?? 10000,
    serverSelectionTimeoutMS: cfg.MONGO_SERVER_SELECTION_TIMEOUT_MS ?? 5000,
    socketTimeoutMS: cfg.MONGO_SOCKET_TIMEOUT_MS ?? 30000,
    waitQueueTimeoutMS: cfg.MONGO_WAIT_QUEUE_TIMEOUT_MS ?? 5000,
  };
  if (cfg.MONGO_REPLICA_SET) options.replicaSet = cfg.MONGO_REPLICA_SET;
  if (cfg.MONGO_USE_SSL) {
    options.tls = true;
    options.tlsAllowInvalidCertificates = !cfg.MONGO_VALIDATE_SSL;
  }
  return options;
}

export class MongoAdapter extends DatabaseAdapter {
  constructor(cfg, { url, options } = {}) {
    super();
    this.cfg = cfg;
    this.url = url ?? buildUrl(cfg);
    this.options = options ?? buildOptions(cfg);
    this.client = null;
    this.db = null;
  }

  async connect() {
    this.client = new MongoClient(this.url, this.options);
    await this.client.connect();
    this.db = this.client.db(this.cfg.MONGO_DATABASE);
    logger.info({ db: this.cfg.MONGO_DATABASE }, 'mongo connected');
  }

  async disconnect() {
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.db = null;
    }
  }

  async healthcheck() {
    if (!this.db) return false;
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch (err) {
      logger.warn({ err }, 'mongo healthcheck failed');
      return false;
    }
  }

  async countScores({ includeSimulated = true } = {}) {
    const filter = includeSimulated ? {} : { $or: [{ name: { $exists: false } }, { name: { $not: /^sim\d+$/i } }] };
    return this.db.collection('highscore').countDocuments(filter);
  }

  async listTopScores(limit = 10, { includeSimulated = true, offset = 0 } = {}) {
    const filter = includeSimulated ? {} : { $or: [{ name: { $exists: false } }, { name: { $not: /^sim\d+$/i } }] };
    const docs = await this.db
      .collection('highscore')
      .find(filter, { projection: { _id: 0, name: 1, cloud: 1, zone: 1, host: 1, score: 1 } })
      .sort({ score: -1 })
      .skip(offset)
      .limit(limit)
      .toArray();
    return docs;
  }

  async insertScore(record) {
    const doc = { ...record, date: record.date ?? new Date().toISOString() };
    await this.db.collection('highscore').insertOne(doc, {
      writeConcern: { w: 'majority', j: true, wtimeoutMS: 10000 },
    });
  }

  async createUser(name) {
    const result = await this.db
      .collection('userstats')
      .insertOne({ name: name ?? null, date: new Date().toISOString() }, { writeConcern: { w: 'majority', j: true, wtimeoutMS: 10000 } });
    return { id: result.insertedId.toString() };
  }

  async updateUserStats(id, patch) {
    let _id;
    try {
      _id = new ObjectId(id);
    } catch {
      // Allow non-ObjectId ids (e.g. UUID strings from a Postgres-backed deployment migrating in).
      _id = id;
    }
    const { name, ...rest } = patch;
    const update = {
      $set: { ...rest, date: new Date().toISOString(), ...(name != null ? { name } : {}) },
      $inc: { updateCounter: 1 },
    };
    if (name == null) update.$setOnInsert = { name: null };
    await this.db.collection('userstats').updateOne(
      { _id },
      update,
      { upsert: true, writeConcern: { w: 'majority', j: true, wtimeoutMS: 10000 } },
    );
  }

  async listUserStats({ maxAgeSeconds = 300, includeSimulated = true } = {}) {
    const filter = {
      score: { $exists: true },
      date: { $gte: new Date(Date.now() - maxAgeSeconds * 1000).toISOString() },
    };
    if (!includeSimulated) {
      filter.$or = [{ name: { $exists: false } }, { name: { $not: /^sim\d+$/i } }];
    }
    const docs = await this.db
      .collection('userstats')
      .find(filter)
      .sort({ _id: 1 })
      .toArray();
    return docs.map((d) => ({
      id: d._id.toString(),
      name: d.name,
      cloud: d.cloud,
      zone: d.zone,
      host: d.host,
      score: d.score,
      level: d.level,
      lives: d.lives,
      et: d.elapsedTime,
      txncount: d.updateCounter,
      date: d.date,
    }));
  }
}

export default MongoAdapter;
