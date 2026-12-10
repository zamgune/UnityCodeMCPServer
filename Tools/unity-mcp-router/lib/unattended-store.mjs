import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

// The projects the user has put in unattended mode. While a project is listed
// here and its entry has not run out, agent sessions may release that project's
// stuck operations themselves (`unity_router_operation_release` in the broker).
// The file lives beside the workspace lease file, whose directory that store
// has already checked, so the switch survives a broker restart.

function validEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.projectName !== 'string' || !raw.projectName) return null;
  if (!Number.isFinite(raw.since)) return null;
  if (raw.until != null && !Number.isFinite(raw.until)) return null;
  return Object.freeze({ projectName: raw.projectName, since: raw.since, until: raw.until ?? null });
}

export class UnattendedStore {
  constructor(filePath, entries = new Map(), loadError = null) {
    this.filePath = filePath;
    this.entries = entries;
    // Why the file on disk was not used, if it was not. The store then starts
    // with no project in unattended mode, which is the cautious reading.
    this.loadError = loadError;
    this.tail = Promise.resolve();
  }

  /** A store that keeps nothing on disk. */
  static memory() {
    return new UnattendedStore(null);
  }

  static async open(filePath) {
    let text;
    try {
      text = await readFile(filePath, 'utf8');
    } catch (error) {
      return new UnattendedStore(filePath, new Map(), error.code === 'ENOENT' ? null : error.message);
    }
    try {
      const payload = JSON.parse(text);
      if (payload?.version !== 1 || !payload.projects || typeof payload.projects !== 'object') {
        throw new Error('unexpected layout');
      }
      const entries = new Map();
      for (const [projectKey, raw] of Object.entries(payload.projects)) {
        const entry = validEntry(raw);
        if (!entry) throw new Error(`invalid entry for ${projectKey}`);
        entries.set(projectKey, entry);
      }
      return new UnattendedStore(filePath, entries);
    } catch (error) {
      return new UnattendedStore(filePath, new Map(), `unattended store ignored: ${error.message}`);
    }
  }

  /** The entry of a project that is in unattended mode right now, else null. */
  get(projectKey, now = Date.now()) {
    const entry = this.entries.get(projectKey);
    if (!entry) return null;
    return entry.until == null || entry.until > now ? entry : null;
  }

  async set(projectKey, { projectName, until = null }, now = Date.now()) {
    const entry = validEntry({ projectName, since: now, until });
    if (!entry) throw new Error('invalid unattended entry');
    await this.#change(now, (next) => next.set(projectKey, entry));
    return entry;
  }

  clear(projectKey, now = Date.now()) {
    return this.#change(now, (next) => next.delete(projectKey));
  }

  // Memory follows the file: a change that could not be written is not made.
  #change(now, apply) {
    const result = this.tail.then(async () => {
      const next = new Map([...this.entries].filter(([, entry]) => entry.until == null || entry.until > now));
      apply(next);
      await this.#persist(next);
      // The file now says `next`, so memory follows it even when the step
      // that makes the rename survive a crash fails; the caller still hears.
      this.entries = next;
      await this.#syncDirectory();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #persist(entries) {
    if (this.filePath == null) return;
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ version: 1, projects: Object.fromEntries(entries) }, null, 2)}\n`);
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temporary, this.filePath);
    } catch (error) {
      try { await handle?.close(); } catch { /* keep the first failure */ }
      try { await unlink(temporary); } catch { /* it may not exist */ }
      throw error;
    }
  }

  async #syncDirectory() {
    if (this.filePath == null) return;
    const directory = await open(path.dirname(this.filePath), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
}
