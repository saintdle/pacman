import { randomUUID } from 'node:crypto';
import { DatabaseAdapter } from './adapter.js';

const MAX_MEMORY_SCORES = 10_000;
const MAX_MEMORY_USERS = 10_000;

export class MemoryAdapter extends DatabaseAdapter {
  constructor({ maxScores = MAX_MEMORY_SCORES, maxUsers = MAX_MEMORY_USERS } = {}) {
    super();
    this.maxScores = maxScores;
    this.maxUsers = maxUsers;
    this.highscores = [];
    this.users = new Map();
  }

  async connect() {}
  async disconnect() {}
  async healthcheck() {
    return true;
  }

  async countScores({ includeSimulated = true } = {}) {
    if (includeSimulated) return this.highscores.length;
    return this.highscores.filter((score) => !/^sim\d+$/i.test(score.name ?? '')).length;
  }

  async listTopScores(limit = 10, { includeSimulated = true, offset = 0 } = {}) {
    return [...this.highscores]
      .filter((score) => includeSimulated || !/^sim\d+$/i.test(score.name ?? ''))
      .sort((a, b) => b.score - a.score)
      .slice(offset, offset + limit)
      .map(({ name, cloud, zone, host, score }) => ({ name, cloud, zone, host, score }));
  }

  async insertScore(record) {
    this.highscores.push({ ...record, date: record.date ?? new Date().toISOString() });
    if (this.highscores.length > this.maxScores) {
      // ponytail: swap to a bounded min-heap if MemoryAdapter ever handles high-throughput benchmarks.
      this.highscores.sort((a, b) => b.score - a.score);
      this.highscores.length = this.maxScores;
    }
  }

  #evictUsersIfNeeded() {
    while (this.users.size >= this.maxUsers) {
      const oldestKey = this.users.keys().next().value;
      if (oldestKey === undefined) break;
      this.users.delete(oldestKey);
    }
  }

  async createUser(name) {
    this.#evictUsersIfNeeded();
    const id = randomUUID();
    this.users.set(id, { id, name: name ?? null, updateCounter: 0, date: new Date().toISOString() });
    return { id };
  }

  async updateUserStats(id, patch) {
    const existing = this.users.get(id);
    if (!existing) {
      this.#evictUsersIfNeeded();
      // Match upsert semantics of mongo/postgres adapters.
      this.users.set(id, { id, ...patch, name: patch.name ?? null, updateCounter: 1, date: new Date().toISOString() });
      return;
    }
    this.users.set(id, {
      ...existing,
      ...patch,
      name: patch.name ?? existing.name ?? null,
      updateCounter: (existing.updateCounter ?? 0) + 1,
      date: new Date().toISOString(),
    });
  }

  async listUserStats({ maxAgeSeconds = 300, includeSimulated = true } = {}) {
    const cutoff = Date.now() - maxAgeSeconds * 1000;
    return [...this.users.values()]
      .filter((u) => typeof u.score === 'number')
      .filter((u) => Date.parse(u.date) >= cutoff)
      .filter((u) => includeSimulated || !/^sim\d+$/i.test(u.name ?? ''))
      .map((u) => ({
        id: u.id,
        name: u.name,
        cloud: u.cloud,
        zone: u.zone,
        host: u.host,
        score: u.score,
        level: u.level,
        lives: u.lives,
        et: u.elapsedTime,
        txncount: u.updateCounter,
        date: u.date,
      }));
  }
}

export default MemoryAdapter;
