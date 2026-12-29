import { type ColName, type Collections, type Data, emptyData } from "./types";
import { merge, sameData } from "./merge";
import { graph, GraphError } from "./graph";

const LOCAL_KEY = "tripLog.data.v2";
const ETAG_KEY = "tripLog.etag.v2";
const DIRTY_KEY = "tripLog.dirty.v2";
// A plain file in the user's own OneDrive: Apps/SawtoothTripLog/trip-log.json
const ITEM = "/me/drive/root:/Apps/SawtoothTripLog/trip-log.json";
const FILE = ITEM + ":/content";
// One copy of the OneDrive file per day, taken the first time any device syncs that day.
const BACKUPS = "/me/drive/root:/Apps/SawtoothTripLog/backups";
const BACKUP_DAY_KEY = "tripLog.backupDay";
const LAST_SYNC_KEY = "tripLog.lastSync";
/** A copy this old that hasn't synced yet this session isn't edited while online (see Store.editBlocked). */
const STALE_MS = 24 * 3600 * 1000;

export interface Backup { name: string; label: string; url: string }

const localDay = (d = new Date()) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

/** Every record and delete in d, dated now, so a merge on any device takes them over newer edits. */
export function restamp(d: Data, now = new Date().toISOString()): Data {
  const out = emptyData();
  for (const col of ["trips", "stops", "reminders"] as ColName[]) {
    for (const [id, r] of Object.entries(d[col] || {})) (out[col] as Record<string, unknown>)[id] = { ...r, updatedAt: now };
  }
  for (const k of Object.keys(d.tombstones || {})) out.tombstones[k] = now;
  return out;
}

export type SyncState = "local" | "syncing" | "synced" | "offline" | "error";

function readLocal<T>(k: string, fallback: T): T {
  try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
}
function writeLocal(k: string, v: unknown) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ }
}

/**
 * Holds all trips/stops/reminders. Every change is written to this device first,
 * then pushed to a JSON file in the user's OneDrive. Conflicting writes from
 * another device are merged record by record (see merge.ts).
 */
export class Store {
  data: Data = readLocal<Data>(LOCAL_KEY, emptyData());
  sync: SyncState = "local";
  lastError = "";
  lastErrorValue: unknown = null;
  private etag: string | null = readLocal<string | null>(ETAG_KEY, null);
  private dirty = readLocal<boolean>(DIRTY_KEY, false);
  private timer: number | undefined;
  private pushing = false;
  private remote = false;
  private listeners = new Set<() => void>();
  /** True once this device has merged with OneDrive this session (or never syncs). Until then its copy may be months old. */
  private syncedThisSession = false;
  private firstSync = new Set<() => void>();

  /**
   * Background jobs that rewrite records (map pins, calendar read-back, photo and contact
   * bookkeeping) stamp them with the current time, and the newest stamp wins a merge. Run on a
   * stale copy, they would make old records look newer than the edits other devices made
   * (this wiped a trip's updates on 2026-12-29). So they wait until this device has synced.
   */
  get trusted() { return this.syncedThisSession || this.localOnly; }
  /** Set when there's no OneDrive to sync with (no sign-in configured): this device's copy is the only one. */
  localOnly = false;
  /** Run fn once this device has synced this session (right away if it already has). */
  whenTrusted(fn: () => void) { if (this.trusted) fn(); else this.firstSync.add(fn); }

  /** When this device last merged with OneDrive (any session). */
  get lastSync(): string | null { return readLocal<string | null>(LAST_SYNC_KEY, null); }
  /**
   * Hand edits made on an old copy are dated now, so they'd beat newer edits to the same stop made
   * elsewhere. While online with a copy over a day old, wait for the sync. Offline edits (in the field,
   * on a copy that synced recently) are always allowed.
   */
  get editBlocked(): boolean {
    if (this.trusted || !this.remote || !navigator.onLine) return false;
    const last = this.lastSync;
    return !last || Date.now() - new Date(last).getTime() > STALE_MS;
  }

  /**
   * Put a backup back: its records and deletes win over whatever is here now, and anything
   * created since the backup is kept. The current state is saved as a backup first.
   */
  async restore(d: Partial<Data>) {
    if (this.remote) {
      const t = new Date();
      await this.saveBackup("trip-log-" + localDay(t) + "-before-restore-" + String(t.getHours()).padStart(2, "0") + String(t.getMinutes()).padStart(2, "0") + ".json", this.data).catch(() => undefined);
    }
    this.data = merge(this.data, restamp({ ...emptyData(), ...d }));
    this.changed();
  }

  /** Daily backups in OneDrive, newest first. */
  async listBackups(): Promise<Backup[]> {
    try {
      const r = await graph<{ value: { name: string; "@microsoft.graph.downloadUrl": string }[] }>(BACKUPS + ":/children?$top=200");
      return r.data.value
        .filter((f) => /^trip-log-\d{4}-\d{2}-\d{2}.*\.json$/.test(f.name))
        .sort((a, b) => b.name.localeCompare(a.name))
        .map((f) => ({ name: f.name, url: f["@microsoft.graph.downloadUrl"], label: backupLabel(f.name) }));
    } catch (e) {
      if (e instanceof GraphError && e.status === 404) return [];
      throw e;
    }
  }

  async readBackup(b: Backup): Promise<Data> {
    const res = await fetch(b.url);
    if (!res.ok) throw new Error("Couldn't download that backup (" + res.status + ")");
    return { ...emptyData(), ...((await res.json()) as Partial<Data>) };
  }

  private async saveBackup(name: string, d: Data) {
    await graph(BACKUPS + "/" + name + ":/content", { method: "PUT", body: JSON.stringify(d), raw: true, headers: { "Content-Type": "application/json" } });
  }

  /** First sync of the day on this device: keep a copy of the OneDrive file as it stood, unless another device already did. */
  private async dailyBackup(remote: Data) {
    const day = localDay();
    if (readLocal<string>(BACKUP_DAY_KEY, "") === day) return;
    const name = "trip-log-" + day + ".json";
    try {
      try { await graph(BACKUPS + "/" + name); writeLocal(BACKUP_DAY_KEY, day); return; }
      catch (e) { if (!(e instanceof GraphError && e.status === 404)) return; }
      await this.saveBackup(name, remote);
      writeLocal(BACKUP_DAY_KEY, day);
    } catch { /* try again next sync */ }
  }

  onChange(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() { this.listeners.forEach((f) => f()); }

  get<C extends ColName>(col: C, id: string): Collections[C][string] | undefined {
    return this.data[col][id] as Collections[C][string] | undefined;
  }
  all<C extends ColName>(col: C): [string, Collections[C][string]][] {
    return Object.entries(this.data[col]) as [string, Collections[C][string]][];
  }

  put<C extends ColName>(col: C, id: string, rec: Collections[C][string], touch = true) {
    if (touch) rec.updatedAt = new Date().toISOString();
    (this.data[col] as Record<string, unknown>)[id] = rec;
    delete this.data.tombstones[col + "/" + id];
    this.changed();
  }

  remove(col: ColName, id: string) {
    delete (this.data[col] as Record<string, unknown>)[id];
    this.data.tombstones[col + "/" + id] = new Date().toISOString();
    this.changed();
  }

  /** Replace everything (used by import). */
  replaceAll(d: Data) { this.data = merge(this.data, d); this.changed(); }

  private changed() {
    writeLocal(LOCAL_KEY, this.data);
    this.dirty = true; writeLocal(DIRTY_KEY, true);
    this.emit();
    this.schedule();
  }

  private schedule(ms = 1200) {
    if (!this.remote) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.push(), ms);
  }

  /** Turn on OneDrive sync (after sign-in): pull, merge with this device, push if needed. */
  async connectRemote() {
    this.remote = true;
    window.addEventListener("online", () => void this.pull());
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void this.pull(); });
    await this.pull();
  }

  async pull() {
    if (!this.remote) return;
    if (!navigator.onLine) { this.setSync("offline"); return; }
    this.setSync("syncing");
    try {
      const r = await this.fetchRemote();
      if (r) {
        await this.dailyBackup(r.data);
        const merged = merge(this.data, r.data);
        const needPush = this.dirty || !sameData(merged, r.data);
        this.etag = r.etag; writeLocal(ETAG_KEY, r.etag);
        this.data = merged; writeLocal(LOCAL_KEY, merged);
        this.emit();
        this.markSynced();
        if (needPush) { this.dirty = true; await this.push(); } else { this.setDirty(false); this.setSync("synced"); }
      } else {
        this.etag = null;
        this.markSynced();
        await this.push();
      }
    } catch (e) { this.fail(e); }
  }

  async push(): Promise<void> {
    if (!this.remote || this.pushing) return;
    if (!navigator.onLine) { this.setSync("offline"); return; }
    this.pushing = true;
    this.setSync("syncing");
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = JSON.stringify(this.data);
        try {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (this.etag) headers["If-Match"] = this.etag;
          const r = await graph<{ eTag?: string }>(FILE, { method: "PUT", body: snapshot, raw: true, headers });
          this.etag = r.data?.eTag ?? r.etag; writeLocal(ETAG_KEY, this.etag);
          if (JSON.stringify(this.data) === snapshot) this.setDirty(false);
          this.setSync("synced");
          if (this.dirty) this.schedule(300);
          return;
        } catch (e) {
          if (e instanceof GraphError && (e.status === 412 || e.status === 409)) {
            const r = await this.fetchRemote();
            if (r) { this.data = merge(this.data, r.data); this.etag = r.etag; writeLocal(LOCAL_KEY, this.data); this.emit(); }
            else this.etag = null;
            continue;
          }
          throw e;
        }
      }
      throw new Error("Another device kept saving at the same time. Will retry.");
    } catch (e) { this.fail(e); this.schedule(15000); }
    finally { this.pushing = false; }
  }

  private async fetchRemote(): Promise<{ data: Data; etag: string | null } | null> {
    try {
      // Metadata first: its eTag is what If-Match on save is checked against.
      const meta = await graph<{ eTag: string; "@microsoft.graph.downloadUrl": string }>(ITEM);
      const res = await fetch(meta.data["@microsoft.graph.downloadUrl"]);
      if (!res.ok) throw new Error("Couldn't download your saved data (" + res.status + ")");
      const d = (await res.json()) as Partial<Data> | null;
      return { data: { ...emptyData(), ...(d && typeof d === "object" ? d : {}) }, etag: meta.data.eTag };
    } catch (e) {
      if (e instanceof GraphError && e.status === 404) return null;
      throw e;
    }
  }

  private markSynced() {
    writeLocal(LAST_SYNC_KEY, new Date().toISOString());
    if (this.syncedThisSession) return;
    this.syncedThisSession = true;
    const fns = [...this.firstSync]; this.firstSync.clear();
    fns.forEach((f) => f());
  }

  private setDirty(v: boolean) { this.dirty = v; writeLocal(DIRTY_KEY, v); }
  private setSync(s: SyncState) { if (this.sync !== s) { this.sync = s; this.emit(); } }
  private fail(e: unknown) {
    this.lastErrorValue = e;
    this.lastError = e instanceof Error ? e.message : String(e);
    this.setSync(navigator.onLine ? "error" : "offline");
  }
}

function backupLabel(name: string): string {
  const m = name.match(/^trip-log-(\d{4})-(\d{2})-(\d{2})(-before-restore-(\d{2})(\d{2}))?\.json$/);
  if (!m) return name;
  const day = new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  return m[4] ? day + ", before a restore at " + (+m[5] % 12 || 12) + ":" + m[6] + (+m[5] < 12 ? " AM" : " PM") : day;
}
