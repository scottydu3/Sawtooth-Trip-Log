// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/auth", () => ({ getToken: async () => "token" }));

import { merge } from "../src/merge";
import { emptyData, type Reminder, type Stop } from "../src/types";
import { Store, restamp } from "../src/store";
import { CalendarSync } from "../src/calendar";

/** Minimal in-memory stand-in for the Graph endpoints the app uses. */
function fakeGraph() {
  const s = { file: null as string | null, etag: 0, events: new Map<string, any>(), seq: 0, calls: [] as string[], backups: new Map<string, string>() };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers });
  const handle = (method: string, path: string, body: any, headers: Record<string, string>): Response => {
    s.calls.push(method + " " + path);
    if (path === "/me/drive/root:/Apps/SawtoothTripLog/trip-log.json") {
      return s.file === null ? json(404, { error: { message: "nf" } }) : json(200, { eTag: '"' + s.etag + '"', "@microsoft.graph.downloadUrl": "https://download.test/f" });
    }
    const bk = path.match(/^\/me\/drive\/root:\/Apps\/SawtoothTripLog\/backups(?:\/([^:]+))?(:\/content|:\/children.*)?$/);
    if (bk) {
      if (bk[2] === ":/content" && method === "PUT") { s.backups.set(bk[1], body); return json(201, { name: bk[1] }); }
      if (bk[2]?.startsWith(":/children")) return s.backups.size ? json(200, { value: [...s.backups.keys()].map((n) => ({ name: n, "@microsoft.graph.downloadUrl": "https://download.test/b/" + n })) }) : json(404, { error: { message: "nf" } });
      return s.backups.has(bk[1]) ? json(200, { name: bk[1] }) : json(404, { error: { message: "nf" } });
    }
    if (path.endsWith("trip-log.json:/content")) {
      if (headers["If-Match"] && headers["If-Match"] !== '"' + s.etag + '"') return json(412, { error: { message: "precondition" } });
      s.file = body; s.etag++;
      return json(200, { eTag: '"' + s.etag + '"' });
    }
    if (path === "/me/events" && method === "POST") {
      const id = "ev" + ++s.seq;
      const ev = { ...JSON.parse(body), id, lastModifiedDateTime: "m" + s.seq };
      s.events.set(id, ev);
      return json(201, ev);
    }
    const m = path.match(/^\/me\/events\/([^?]+)/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const ev = s.events.get(id);
      if (!ev) return json(404, { error: { message: "nf" } });
      if (method === "PATCH") { Object.assign(ev, JSON.parse(body), { lastModifiedDateTime: "m" + ++s.seq }); return json(200, ev); }
      if (method === "DELETE") { s.events.delete(id); return json(204, null); }
      return json(200, ev);
    }
    if (path === "/$batch") {
      const reqs = JSON.parse(body).requests;
      return json(200, { responses: reqs.map((r: any) => {
        const id = decodeURIComponent(r.url.match(/\/me\/events\/([^?]+)/)[1]);
        const ev = s.events.get(id);
        return ev ? { id: r.id, status: 200, body: ev } : { id: r.id, status: 404, body: {} };
      }) });
    }
    return json(500, { error: { message: "unhandled " + path } });
  };
  vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
    if (url === "https://download.test/f") return new Response(s.file, { status: 200 });
    if (url.startsWith("https://download.test/b/")) return new Response(s.backups.get(url.slice(24)) ?? null, { status: 200 });
    const path = url.replace("https://graph.microsoft.com/v1.0", "");
    return handle(init.method || "GET", path, init.body, init.headers || {});
  });
  return s;
}

const stop = (o: Partial<Stop> = {}): Stop => ({ tripId: "t1", name: "Ace Hardware", kind: "", address: "1 Main St", city: "Boise", phone: "", website: "", status: "new", visitedOn: "2026-10-06", contacts: [], notes: [], createdAt: "2026-10-06T00:00:00Z", updatedAt: "2026-10-06T00:00:00Z", ...o });
const rem = (o: Partial<Reminder> = {}): Reminder => ({ stopId: "s1", tripId: "t1", title: "Call Dana", dueAt: "2026-10-09T15:00:00.000Z", durationMin: 30, details: "", done: false, createdAt: "x", updatedAt: "x", ...o });

beforeEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });

describe("merge", () => {
  it("keeps the newer record and honours newer deletes", () => {
    const a = emptyData(), b = emptyData();
    a.stops.s1 = stop({ name: "old", updatedAt: "2026-10-06T01:00:00Z" });
    b.stops.s1 = stop({ name: "new", updatedAt: "2026-10-06T02:00:00Z" });
    a.stops.s2 = stop({ updatedAt: "2026-10-06T01:00:00Z" });
    b.tombstones["stops/s2"] = "2026-10-06T03:00:00Z";
    b.stops.s3 = stop({ updatedAt: "2026-10-06T05:00:00Z" });
    a.tombstones["stops/s3"] = "2026-10-06T04:00:00Z"; // re-created after delete: record wins
    const m = merge(a, b);
    expect(m.stops.s1.name).toBe("new");
    expect(m.stops.s2).toBeUndefined();
    expect(m.stops.s3).toBeDefined();
  });
});

describe("OneDrive store", () => {
  it("creates the file, then merges edits from two devices", async () => {
    const g = fakeGraph();
    const phone = new Store();
    await phone.connectRemote();
    phone.put("stops", "s1", stop());
    await phone.push();
    expect(JSON.parse(g.file!).stops.s1.name).toBe("Ace Hardware");

    // Second device starts from an empty cache.
    localStorage.clear();
    const laptop = new Store();
    await laptop.connectRemote();
    expect(laptop.get("stops", "s1")?.name).toBe("Ace Hardware");

    // Both edit before syncing: laptop adds a stop, phone renames s1.
    laptop.put("stops", "s2", stop({ name: "Lumber Co" }));
    await laptop.push();
    phone.put("stops", "s1", { ...phone.get("stops", "s1")!, name: "Ace Hardware Boise" });
    await phone.push(); // gets 412, merges, retries
    const saved = JSON.parse(g.file!);
    expect(saved.stops.s1.name).toBe("Ace Hardware Boise");
    expect(saved.stops.s2.name).toBe("Lumber Co");
    expect(phone.sync).toBe("synced");
  });
});

describe("stale device", () => {
  it("does no background rewrites until it has merged with OneDrive", async () => {
    // A laptop holding an October copy of a stop the phone has since updated.
    const g = fakeGraph();
    const fresh = emptyData();
    fresh.stops.s1 = stop({ name: "Ace Hardware", status: "customer", updatedAt: "2026-12-01T00:00:00Z" });
    g.file = JSON.stringify(fresh); g.etag = 1;
    const old = emptyData();
    old.stops.s1 = stop({ status: "new", updatedAt: "2026-10-10T00:00:00Z" });
    localStorage.setItem("tripLog.data.v2", JSON.stringify(old));

    const laptop = new Store();
    let ran = 0;
    laptop.whenTrusted(() => ran++);
    expect(laptop.trusted).toBe(false); // before sign-in finishes: hands off
    await laptop.connectRemote();
    expect(laptop.trusted).toBe(true);
    expect(ran).toBe(1);
    expect(laptop.get("stops", "s1")!.status).toBe("customer");
    expect(JSON.parse(g.file!).stops.s1.status).toBe("customer");
  });

  it("stays hands-off when its first sync fails", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 }));
    const laptop = new Store();
    let ran = 0;
    laptop.whenTrusted(() => ran++);
    await laptop.connectRemote();
    expect(laptop.trusted).toBe(false);
    expect(ran).toBe(0);
  });
});

describe("backups", () => {
  it("keeps one copy of the OneDrive file per day and restores it over newer, wrong edits", async () => {
    const g = fakeGraph();
    const good = emptyData();
    good.stops.s1 = stop({ status: "customer", contacts: [{ id: "c1", name: "Dana Ruiz", role: "", phone: "", email: "", notes: "" }], updatedAt: "2026-12-21T00:00:00Z" });
    good.tombstones["stops/gone"] = "2026-10-12T00:00:00Z";
    g.file = JSON.stringify(good); g.etag = 1;

    const phone = new Store();
    await phone.connectRemote();
    expect(g.backups.size).toBe(1);
    const [name] = [...g.backups.keys()];
    expect(name).toMatch(/^trip-log-\d{4}-\d{2}-\d{2}\.json$/);
    await phone.pull();
    expect(g.backups.size).toBe(1); // once a day

    // Something then overwrites the stop with old data dated later, and brings back a deleted one.
    phone.put("stops", "s1", stop({ status: "new" }));
    phone.put("stops", "gone", stop({ name: "Deleted in October" }));
    phone.put("stops", "s9", stop({ name: "Added today" }));
    await phone.push();

    const list = await phone.listBackups();
    expect(list[0].name).toBe(name);
    await phone.restore(await phone.readBackup(list[0]));
    await phone.push();
    const saved = JSON.parse(g.file!);
    expect(saved.stops.s1.status).toBe("customer");
    expect(saved.stops.s1.contacts[0].name).toBe("Dana Ruiz");
    expect(saved.stops.gone).toBeUndefined();
    expect(saved.stops.s9.name).toBe("Added today"); // newer additions stay
    expect([...g.backups.keys()].some((n) => n.includes("before-restore"))).toBe(true);
  });

  it("restamp dates every record and delete with the same time", () => {
    const d = emptyData();
    d.stops.a = stop(); d.tombstones["stops/b"] = "2026-01-01T00:00:00Z";
    const r = restamp(d, "2027-01-01T00:00:00.000Z");
    expect(r.stops.a.updatedAt).toBe("2027-01-01T00:00:00.000Z");
    expect(r.tombstones["stops/b"]).toBe("2027-01-01T00:00:00.000Z");
    expect(d.stops.a.updatedAt).toBe("2026-10-06T00:00:00Z"); // original untouched
  });
});

describe("edit guard", () => {
  it("holds edits on an old copy until it has synced, but never offline", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 }));
    localStorage.setItem("tripLog.lastSync", JSON.stringify("2026-10-01T00:00:00Z"));
    const laptop = new Store();
    await laptop.connectRemote();
    expect(laptop.editBlocked).toBe(true);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(laptop.editBlocked).toBe(false);
    online.mockRestore();

    localStorage.setItem("tripLog.lastSync", JSON.stringify(new Date().toISOString()));
    expect(laptop.editBlocked).toBe(false); // synced recently: fine to edit while it retries
  });
});

describe("Outlook calendar sync", () => {
  it("creates, updates, reads back and deletes events", async () => {
    const g = fakeGraph();
    const store = new Store(); store.localOnly = true;
    const cal = new CalendarSync(store);
    cal.enabled = true; cal.deviceId = "d1";
    store.put("stops", "s1", stop({ contacts: [{ id: "c", name: "Dana Ruiz", role: "Owner", phone: "208-555-0142", email: "", notes: "" }] }));
    store.put("reminders", "r1", rem({ createdBy: "d1", calStatus: "pending" }));
    await cal.push("r1");
    let r = store.get("reminders", "r1")!;
    expect(r.calStatus).toBe("ok");
    const ev = g.events.get(r.eventId!);
    expect(ev.subject).toBe("Call Dana");
    expect(ev.start).toEqual({ dateTime: "2026-10-09T15:00:00.000", timeZone: "UTC" });
    expect(ev.end.dateTime).toBe("2026-10-09T15:30:00.000");
    expect(ev.body.content).toContain("Dana Ruiz · Owner · cell 208-555-0142");

    // Moved in Outlook to an hour later, 60 min long.
    ev.start = { dateTime: "2026-10-09T16:00:00.0000000", timeZone: "UTC" };
    ev.end = { dateTime: "2026-10-09T17:00:00.0000000", timeZone: "UTC" };
    ev.lastModifiedDateTime = "outlook-edit";
    await cal.pullAll();
    r = store.get("reminders", "r1")!;
    expect(r.dueAt).toBe("2026-10-09T16:00:00.000Z");
    expect(r.durationMin).toBe(60);

    // Deleted in Outlook.
    g.events.delete(r.eventId!);
    await cal.pullAll();
    expect(store.get("reminders", "r1")!.calStatus).toBe("removed");
    // Removed reminders are not silently re-created.
    await cal.pullAll();
    expect(g.events.size).toBe(0);
  });

  it("leaves a reminder made on another device to that device", async () => {
    const g = fakeGraph();
    const store = new Store(); store.localOnly = true;
    const cal = new CalendarSync(store);
    cal.enabled = true; cal.deviceId = "laptop";
    store.put("stops", "s1", stop());
    store.put("reminders", "r1", rem({ createdBy: "phone", calStatus: "pending" }));
    await cal.pullAll();
    expect(g.events.size).toBe(0);
  });
});
