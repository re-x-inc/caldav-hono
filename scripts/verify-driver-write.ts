// Driver-calendar write grant verification (svc writer account):
//  stage 1: svc kind, auto grants (svc create -> every existing driver's
//    default; new driver -> active svc), no other grants, ops not
//    auto-granted, grant/revoke, disable/enable/delete, audit log
//  stage 2: file-name / UID prefix enforcement, owner-disabled writes
// Self-contained: temp SQLite data area, spawned server on an ephemeral
// port. Rerunnable.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OPS = "ops-001";
const EMP = "emp-001";
const DRV = "drv-001";
const ADMIN_TOKEN = "verify-driver-write-token-" + Date.now().toString(36);

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") return reject(new Error("no free port"));
      s.close(() => resolve(addr.port));
    });
    s.on("error", reject);
  });
}

const tmp = mkdtempSync(join(tmpdir(), "caldav-driverwrite-"));
const dataDir = join(tmp, "data");
const accountsPath = join(tmp, "accounts.json");
writeFileSync(accountsPath, JSON.stringify({
  accounts: [
    { username: OPS, password: "pw-ops", email: `${OPS}@example.test`, displayName: "Operator" },
    { username: EMP, password: "pw-emp", email: `${EMP}@example.test`, displayName: "Employee" },
    { username: DRV, password: "pw-drv", email: `${DRV}@example.test`, displayName: "Driver" },
  ],
}, null, 2) + "\n", { mode: 0o600 });

const baseEnv = { ...process.env, CALDAV_DATA: dataDir, CALDAV_ACCOUNTS: accountsPath, CALDAV_STORE: "sqlite" };
delete (baseEnv as Record<string, string | undefined>).CALDAV_ADMIN_TOKEN;
const seeded = spawnSync(process.execPath, ["dist/scripts/seed.js"], { env: baseEnv, encoding: "utf8" });
if (seeded.status !== 0) {
  console.error(seeded.stdout, seeded.stderr);
  throw new Error("seed failed");
}

let serverLog = "";
function startServer(extraEnv: Record<string, string>, port: number): ChildProcess {
  const child = spawn(process.execPath, ["dist/src/index.js"], {
    env: { ...baseEnv, PORT: String(port), HOST: "127.0.0.1", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => { serverLog += String(d); });
  child.stderr?.on("data", (d) => { serverLog += String(d); });
  return child;
}

async function waitHealth(base: string, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${serverLog}`);
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}

interface Res { status: number; body: string; etag: string | null; json: Record<string, unknown> | null }
async function raw(base: string, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Res> {
  const res = await fetch(base + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
  return { status: res.status, body: text, etag: res.headers.get("etag"), json };
}

const PW: Record<string, string> = { [OPS]: "pw-ops", [EMP]: "pw-emp", [DRV]: "pw-drv" };
function basic(user: string): string {
  return "Basic " + Buffer.from(`${user}:${PW[user]}`).toString("base64");
}
function dav(base: string, user: string, method: string, path: string, opts: { body?: string; headers?: Record<string, string> } = {}) {
  return raw(base, method, path, {
    Authorization: basic(user),
    ...(opts.body ? { "Content-Type": method === "PUT" ? "text/calendar; charset=utf-8" : "application/xml; charset=utf-8" } : {}),
    ...(opts.headers ?? {}),
  }, opts.body);
}
function admin(base: string, method: string, path: string, body?: unknown, token = ADMIN_TOKEN) {
  return raw(base, method, `/admin${path}`, {
    Authorization: `Bearer ${token}`,
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  }, body !== undefined ? JSON.stringify(body) : undefined);
}

const ALLPROP = '<D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>';
function ics(uid: string, summary: string): string {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//caldav-hono//verify-admin//EN",
    "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261107T000000Z",
    "DTSTART:20261115T110000Z", "DTEND:20261115T120000Z", `SUMMARY:${summary}`,
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
}

const PFX = "daiko-offer-";
const SVC = "svc-001";

const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const server = startServer({ CALDAV_ADMIN_TOKEN: ADMIN_TOKEN }, port);

interface Cal { id: string; readers: string[]; writers: string[]; writerPrefixes?: Record<string, string> }
async function cals(u: string): Promise<Cal[]> {
  const r = await admin(BASE, "GET", `/principals/${u}/calendars`);
  return (r.json?.calendars ?? []) as Cal[];
}
async function calOf(u: string, id: string): Promise<Cal | undefined> {
  return (await cals(u)).find((c) => c.id === id);
}

try {
  await waitHealth(BASE, server);
  check("healthz (spawned sqlite server)", true, BASE);

  // --- before svc exists: driver defaults have no writers -----------------
  const d2 = await admin(BASE, "POST", "/principals", { kind: "drv" });
  PW["drv-002"] = d2.json?.password as string;
  check("setup: drv-002 created", d2.status === 201 && (d2.json?.principal as { username: string })?.username === "drv-002");
  // seed.ts still makes ops-001 a writer of drv-001/default (legacy offer path); that must survive.
  check("setup: drv-001/default writers before svc = legacy seed grant only", (await calOf(DRV, "default"))?.writers.join() === OPS);

  // --- svc kind ------------------------------------------------------------------
  const badSvc = await admin(BASE, "POST", "/principals", { username: "svc-1" });
  check("admin: svc-1 (too few digits) -> 400", badSvc.status === 400, `http=${badSvc.status}`);
  const mk = await admin(BASE, "POST", "/principals", { kind: "svc", displayName: "daiko-server" });
  PW[SVC] = mk.json?.password as string;
  const prov = mk.json?.provision as { owned: string[]; granted: string[] } | undefined;
  check("admin: POST kind=svc allocates svc-001", mk.status === 201 && (mk.json?.principal as { username: string })?.username === SVC, `http=${mk.status}`);
  check("svc: owns default+inbox only (no avail/stage)",
    !!prov && prov.owned.length === 2 && prov.owned.includes("default") && prov.owned.includes("inbox"), `owned=${prov?.owned.join(",")}`);
  check("svc create: provision reports write on every existing driver default",
    !!prov && prov.granted.includes("drv-001/default (write)") && prov.granted.includes("drv-002/default (write)"), prov?.granted.join(","));
  for (const drv of [DRV, "drv-002"]) {
    const def = await calOf(drv, "default");
    check(`${drv}/default has svc-001 as writer with prefix`, !!def && def.writers.includes(SVC) && def.writerPrefixes?.[SVC] === PFX && def.writers.includes(OPS) === (drv === DRV), `writers=${def?.writers.join()} prefix=${def?.writerPrefixes?.[SVC]}`);
  }

  // new driver after svc exists
  const d3 = await admin(BASE, "POST", "/principals", { kind: "drv" });
  PW["drv-003"] = d3.json?.password as string;
  const def3 = await calOf("drv-003", "default");
  check("new drv-003 gets svc-001 as writer automatically", d3.status === 201 && def3?.writers.join() === SVC, `writers=${def3?.writers.join()}`);

  // no other grants for svc; ops not auto-granted
  const opsCals = await cals(OPS);
  check("svc is not a reader of any ops stage calendar", opsCals.filter((c) => c.id.startsWith("stage-")).every((c) => !c.readers.includes(SVC) && !c.writers.includes(SVC)));
  for (const drv of [DRV, "drv-002", "drv-003"]) {
    const a = await calOf(drv, "avail"); const i = await calOf(drv, "inbox"); const dd = await calOf(drv, "default");
    const opsWriter = !!dd?.writers.includes(OPS);
    check(`${drv}: avail/inbox have no svc grant; ops auto-granted? ${opsWriter} (only legacy-seeded drv-001 expected); ops still reads avail`,
      !!a && !!dd && !a.readers.includes(SVC) && !a.writers.includes(SVC) && !(i?.readers.includes(SVC)) && !(i?.writers.includes(SVC))
      && opsWriter === (drv === DRV) && a.readers.includes(OPS));
  }
  const stage = opsCals.find((c) => c.id === "stage-request");
  check("existing grants unchanged: stage-request readers still emp-001 + drivers", !!stage && [EMP, DRV, "drv-002", "drv-003"].every((u) => stage.readers.includes(u)), stage?.readers.join());
  const opsDirect = await dav(BASE, OPS, "PUT", `/calendars/drv-002/default/ops-direct.ics`, { body: ics("ops-direct", "x") });
  check("ops-001 direct PUT to admin-created drv-002 default -> 403", opsDirect.status === 403, `http=${opsDirect.status}`);

  // --- grant / revoke on drv-001 ---------------------------------------------------
  const url = (drv: string, f: string) => `/calendars/${drv}/default/${f}`;
  const revoke = await admin(BASE, "DELETE", `/calendars/${DRV}/default/acl/${SVC}`);
  const noGrant = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}a.ics`), { body: ics(`${PFX}a`, "a") });
  check("no grant: svc PUT -> 403", revoke.status === 200 && noGrant.status === 403, `revoke=${revoke.status} put=${noGrant.status}`);
  const noGrantGet = await dav(BASE, SVC, "GET", url(DRV, "anything.ics"));
  check("no grant: svc GET -> 403", noGrantGet.status === 403, `http=${noGrantGet.status}`);
  const regrant = await admin(BASE, "PUT", `/calendars/${DRV}/default/acl/${SVC}`, { access: "write" });
  check("admin re-grant of svc without prefix defaults to the svc prefix", regrant.status === 200 && ((regrant.json?.calendar as Cal)?.writerPrefixes?.[SVC]) === PFX);
  const put1 = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}a.ics`), { body: ics(`${PFX}a`, "svc-event"), headers: { "If-None-Match": "*" } });
  check("granted: svc PUT (If-None-Match: *) -> 201", put1.status === 201, `http=${put1.status}`);
  const put1b = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}a.ics`), { body: ics(`${PFX}a`, "svc-event"), headers: { "If-None-Match": "*" } });
  check("second PUT with If-None-Match: * -> 412", put1b.status === 412, `http=${put1b.status}`);
  const get1 = await dav(BASE, SVC, "GET", url(DRV, `${PFX}a.ics`));
  check("granted: svc GET -> 200", get1.status === 200 && get1.body.includes("svc-event"), `http=${get1.status}`);
  const ownerSees = await dav(BASE, DRV, "GET", url(DRV, `${PFX}a.ics`));
  check("owner sees the svc-written event", ownerSees.status === 200);
  const put1c = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}a.ics`), { body: ics(`${PFX}a`, "svc-event-2"), headers: { "If-Match": put1.etag ?? "" } });
  check("svc updates own event with If-Match -> 204", put1c.status === 204, `http=${put1c.status}`);
  const del1 = await dav(BASE, SVC, "DELETE", url(DRV, `${PFX}a.ics`));
  check("granted: svc DELETE own event -> 204", del1.status === 204, `http=${del1.status}`);
  const rev2 = await admin(BASE, "DELETE", `/calendars/${DRV}/default/acl/${SVC}`);
  const after = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}b.ics`), { body: ics(`${PFX}b`, "b") });
  check("revoked: svc PUT -> 403", rev2.status === 200 && after.status === 403, `http=${after.status}`);
  const re2 = await admin(BASE, "POST", `/principals/${SVC}/provision`);
  const back = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}b.ics`), { body: ics(`${PFX}b`, "b") });
  check("provision svc again restores the grant (idempotent)", re2.status === 200 && back.status === 201, `http=${back.status}`);

  // --- other calendars stay closed ---------------------------------------------------
  const others: [string, string][] = [
    [DRV, "avail"], ["drv-002", "inbox"], [OPS, "stage-request"], [OPS, "default"], [EMP, "default"],
  ];
  for (const [o, c] of others) {
    const r = await dav(BASE, SVC, "PUT", `/calendars/${o}/${c}/${PFX}z.ics`, { body: ics(`${PFX}z`, "z") });
    check(`svc PUT ${o}/${c} -> 403`, r.status === 403, `http=${r.status}`);
  }
  const rg = await dav(BASE, SVC, "GET", `/calendars/${DRV}/avail/x.ics`);
  const rg2 = await dav(BASE, SVC, "GET", `/calendars/drv-002/inbox/x.ics`);
  check("svc GET drv-001 avail / drv-002 inbox -> 403", rg.status === 403 && rg2.status === 403, `avail=${rg.status} inbox=${rg2.status}`);
  const rev3 = await admin(BASE, "DELETE", `/calendars/drv-002/default/acl/${SVC}`);
  const noOther = await dav(BASE, SVC, "PUT", url("drv-002", `${PFX}a.ics`), { body: ics(`${PFX}a`, "a") });
  check("a grant on drv-001 does not extend: ungranted drv-002 -> 403", rev3.status === 200 && noOther.status === 403, `http=${noOther.status}`);
  await admin(BASE, "PUT", `/calendars/drv-002/default/acl/${SVC}`, { access: "write" });

  // --- stage 2: prefix enforcement --------------------------------------------------------
  const own = await dav(BASE, DRV, "PUT", url(DRV, "mine.ics"), { body: ics("mine-uid", "owner-private") });
  check("owner PUT own event -> 201", own.status === 201);
  const ow = await dav(BASE, SVC, "PUT", url(DRV, "mine.ics"), { body: ics(`${PFX}overwrite`, "hijack") });
  check("svc cannot overwrite owner's file (name outside prefix) -> 403", ow.status === 403, `http=${ow.status}`);
  const ow2 = await dav(BASE, SVC, "PUT", url(DRV, "mine.ics"), { body: ics("mine-uid", "hijack") });
  check("svc cannot overwrite owner's file with owner's UID -> 403", ow2.status === 403, `http=${ow2.status}`);
  const dl = await dav(BASE, SVC, "DELETE", url(DRV, "mine.ics"));
  check("svc cannot delete owner's event -> 403", dl.status === 403, `http=${dl.status}`);
  const badUid = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}c.ics`), { body: ics("other-uid", "c") });
  check("svc PUT prefixed filename with UID outside prefix -> 403", badUid.status === 403, `http=${badUid.status}`);
  const badName = await dav(BASE, SVC, "PUT", url(DRV, "plain.ics"), { body: ics(`${PFX}d`, "d") });
  check("svc PUT filename outside prefix (UID inside) -> 403", badName.status === 403, `http=${badName.status}`);
  const mv1 = await dav(BASE, SVC, "MOVE", url(DRV, "mine.ics"), { headers: { Destination: `${BASE}${url(DRV, `${PFX}m.ics`)}` } });
  const mv2 = await dav(BASE, SVC, "MOVE", url(DRV, `${PFX}b.ics`), { headers: { Destination: `${BASE}${url(DRV, "moved.ics")}` } });
  check("svc MOVE from or to outside prefix -> 403", mv1.status === 403 && mv2.status === 403, `from=${mv1.status} to=${mv2.status}`);
  const mv3 = await dav(BASE, SVC, "MOVE", url(DRV, `${PFX}b.ics`), { headers: { Destination: `${BASE}${url(DRV, `${PFX}b2.ics`)}` } });
  check("svc MOVE within prefix -> 201", mv3.status === 201, `http=${mv3.status}`);
  const still = await dav(BASE, DRV, "GET", url(DRV, "mine.ics"));
  check("owner's event untouched", still.status === 200 && still.body.includes("owner-private"));

  // explicit prefix for a non-svc writer
  const opsGrant = await admin(BASE, "PUT", `/calendars/drv-003/default/acl/${OPS}`, { access: "write", prefix: "ops-" });
  const opsOut = await dav(BASE, OPS, "PUT", url("drv-003", "x.ics"), { body: ics("ops-x", "x") });
  const opsIn = await dav(BASE, OPS, "PUT", url("drv-003", "ops-x.ics"), { body: ics("ops-x", "x") });
  check("explicit prefix works for any writer (ops: outside 403, inside 201)", opsGrant.status === 200 && opsOut.status === 403 && opsIn.status === 201, `out=${opsOut.status} in=${opsIn.status}`);
  const badPrefix = await admin(BASE, "PUT", `/calendars/drv-003/default/acl/${EMP}`, { access: "write", prefix: "a/b" });
  check("admin: prefix with / -> 400", badPrefix.status === 400, `http=${badPrefix.status}`);

  // --- stage 2: owner disabled -----------------------------------------------------------------
  await dav(BASE, SVC, "PUT", url("drv-002", `${PFX}keep.ics`), { body: ics(`${PFX}keep`, "keep") });
  await admin(BASE, "POST", "/principals/drv-002/disable");
  const dPut = await dav(BASE, SVC, "PUT", url("drv-002", `${PFX}new.ics`), { body: ics(`${PFX}new`, "n") });
  const dDel = await dav(BASE, SVC, "DELETE", url("drv-002", `${PFX}keep.ics`));
  check("owner disabled: svc PUT and DELETE -> 403", dPut.status === 403 && dDel.status === 403, `put=${dPut.status} del=${dDel.status}`);
  await admin(BASE, "POST", "/principals/drv-002/enable");
  const ePut = await dav(BASE, SVC, "PUT", url("drv-002", `${PFX}new.ics`), { body: ics(`${PFX}new`, "n") });
  check("owner enabled again: svc PUT -> 201", ePut.status === 201, `http=${ePut.status}`);

  // --- svc disable / enable / delete ------------------------------------------------------------------
  await admin(BASE, "POST", `/principals/${SVC}/disable`);
  const sd = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}e.ics`), { body: ics(`${PFX}e`, "e") });
  check("svc disabled -> 403", sd.status === 403, `http=${sd.status}`);
  await admin(BASE, "POST", `/principals/${SVC}/enable`);
  const se = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}e.ics`), { body: ics(`${PFX}e`, "e") });
  check("svc enabled -> PUT 201 (grants survived)", se.status === 201, `http=${se.status}`);
  // a driver created while svc is disabled catches up on enable
  await admin(BASE, "POST", `/principals/${SVC}/disable`);
  const d4 = await admin(BASE, "POST", "/principals", { kind: "drv" });
  const missed = await calOf("drv-004", "default");
  await admin(BASE, "POST", `/principals/${SVC}/enable`);
  const caught = await calOf("drv-004", "default");
  check("driver created while svc disabled: no grant, then granted on svc enable", d4.status === 201 && missed?.writers.length === 0 && caught?.writers.join() === SVC, `missed=${missed?.writers.join()} caught=${caught?.writers.join()}`);

  const sdel = await admin(BASE, "DELETE", `/principals/${SVC}`);
  let gone = true;
  for (const drv of [DRV, "drv-002", "drv-003", "drv-004"]) {
    const dd = await calOf(drv, "default");
    if (!dd || dd.writers.includes(SVC) || dd.writerPrefixes?.[SVC]) gone = false;
  }
  check("svc delete -> removed from every driver's default (writers and prefix)", sdel.status === 204 && gone);
  const afterDel = await dav(BASE, SVC, "PUT", url(DRV, `${PFX}f.ics`), { body: ics(`${PFX}f`, "f") });
  check("deleted svc credential -> 401", afterDel.status === 401, `http=${afterDel.status}`);
  const oo = await calOf("drv-003", "default");
  check("other writers (ops-001 with explicit prefix) unaffected by svc delete", oo?.writers.join() === OPS && oo.writerPrefixes?.[OPS] === "ops-");

  // --- audit log -----------------------------------------------------------------------------------------------
  const auditLines = serverLog.split("\n").filter((l) => l.includes("] audit "));
  check("audit: non-owner writes logged (actor, method, path, status)",
    auditLines.some((l) => l.includes(`actor=${SVC} PUT /calendars/${DRV}/default/${PFX}a.ics -> 201`)) &&
    auditLines.some((l) => l.includes(`actor=${SVC} DELETE /calendars/${DRV}/default/mine.ics -> 403`)) &&
    auditLines.some((l) => l.includes(`actor=${SVC} MOVE `)), `${auditLines.length} lines`);
  check("audit: owner's own writes not logged", !auditLines.some((l) => l.includes(`actor=${DRV} `)));
} finally {
  server.kill("SIGTERM");
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "VERIFY-DRIVER-WRITE: ALL PASS" : `VERIFY-DRIVER-WRITE: ${failures} FAILURES`);
if (failures > 0 && serverLog) console.log("--- server log ---\n" + serverLog.slice(-3000));
process.exit(failures === 0 ? 0 : 1);
