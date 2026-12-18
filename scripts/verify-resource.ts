// Resource calendar verification (S0): rooms are invited like people and
// answer for themselves.
//  1 admin creates res-001 (ROOM, cap 8, max 120 min, open) and res-002
//    (equipment, approver = ops-001, reservable only by ops-001)
//  2 invite room -> ACCEPTED (master + room copy + organizer REPLY)
//  3 overlapping invite from another organizer -> DECLINED, no copy left
//  4 adjacent slot (end == start) is free -> ACCEPTED
//  5 moving the first booking away frees the slot; a retry then succeeds
//  6 too-long booking -> DECLINED; room + person both ACCEPT (no first-come clash)
//  7 not-allowed organizer on res-002 -> DECLINED; approver flow TENTATIVE -> approve
//  8 direct write by an ACL writer into the room calendar overlapping -> 409
//  9 recurring series: a later overlapping single event is DECLINED
// 10 free-busy-query on the room, delete of master releases the slot
// Self-contained (temp SQLite, ephemeral port). Rerunnable.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFileName } from "../src/scheduling.js";

const OPS = "ops-001", EMP = "emp-001", DRV = "drv-001", ROOM = "res-001", PROJ = "res-002";
const TOKEN = "verify-resource-" + Date.now().toString(36);
let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
}
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => { const a = s.address(); if (!a || typeof a === "string") return reject(new Error("port")); s.close(() => resolve(a.port)); });
  s.on("error", reject);
});

const tmp = mkdtempSync(join(tmpdir(), "caldav-res-"));
const accountsPath = join(tmp, "accounts.json");
writeFileSync(accountsPath, JSON.stringify({ accounts: [
  { username: OPS, password: "pw-ops", email: `${OPS}@example.test`, displayName: "Operator" },
  { username: EMP, password: "pw-emp", email: `${EMP}@example.test`, displayName: "Employee" },
  { username: DRV, password: "pw-drv", email: `${DRV}@example.test`, displayName: "Driver" },
] }) + "\n", { mode: 0o600 });
const env = { ...process.env, CALDAV_DATA: join(tmp, "data"), CALDAV_ACCOUNTS: accountsPath, CALDAV_STORE: "sqlite", CALDAV_ADMIN_TOKEN: TOKEN };
const seeded = spawnSync(process.execPath, ["dist/scripts/seed.js"], { env, encoding: "utf8" });
if (seeded.status !== 0) { console.error(seeded.stdout, seeded.stderr); throw new Error("seed failed"); }
const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const server: ChildProcess = spawn(process.execPath, ["dist/src/index.js"], { env: { ...env, PORT: String(port), HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"] });
let log = ""; server.stdout?.on("data", (d) => { log += String(d); }); server.stderr?.on("data", (d) => { log += String(d); });
for (let i = 0; ; i += 1) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* wait */ }
  if (i > 100) throw new Error("server not up: " + log);
  await new Promise((r) => setTimeout(r, 100));
}
const PW: Record<string, string> = { [OPS]: "pw-ops", [EMP]: "pw-emp", [DRV]: "pw-drv" };
async function dav(user: string, method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, { method, headers: { Authorization: "Basic " + Buffer.from(`${user}:${PW[user]}`).toString("base64"), ...(body ? { "Content-Type": method === "PUT" ? "text/calendar; charset=utf-8" : "application/xml; charset=utf-8" } : {}), ...headers }, body, redirect: "manual" });
  return { status: res.status, body: await res.text() };
}
async function admin(method: string, path: string, body?: unknown) {
  const res = await fetch(BASE + "/admin" + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text(); let j: unknown = null; try { j = JSON.parse(t); } catch { /* none */ }
  return { status: res.status, json: j as Record<string, unknown> | null };
}
const ps = (text: string, email: string): string | null => {
  for (const l of text.split(/\r?\n/)) if (l.toUpperCase().startsWith("ATTENDEE") && l.includes(`mailto:${email}`)) return /PARTSTAT=([^;:]+)/i.exec(l)?.[1] ?? "NEEDS-ACTION";
  return null;
};
const run = Date.now().toString(36);
function ics(uid: string, organizer: string, start: string, end: string, attendees: string[], extra: string[] = []): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//verify-resource//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z",
    `DTSTART:${start}`, `DTEND:${end}`, "SUMMARY:meeting", `ORGANIZER:mailto:${organizer}@example.test`,
    ...attendees.map((a) => `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}@example.test`), ...extra, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
}
const put = (user: string, cal: string, uid: string, body: string, headers: Record<string, string> = {}) =>
  dav(user, "PUT", `/calendars/${user}/${cal}/${uid}.ics`, body, headers);
const master = async (user: string, cal: string, uid: string) => (await dav(user, "GET", `/calendars/${user}/${cal}/${uid}.ics`)).body;
const roomCopy = async (res: string, uid: string) => dav(OPS, "GET", `/calendars/${res}/default/${copyFileName(uid)}`);

try {
  // 1 provisioning
  const a = await admin("PUT", `/resources/${ROOM}`, { cutype: "ROOM", displayName: "会議室A", capacity: 8, location: "3F", maxMinutes: 120, assetId: "asset-room-a" });
  const b = await admin("PUT", `/resources/${PROJ}`, { cutype: "RESOURCE", displayName: "プロジェクタ", approval: "approver", approver: OPS, reservableBy: [OPS] });
  check("res-001 created (201, type=location)", a.status === 201 && (a.json?.resource as { type: string }).type === "location");
  check("res-002 created (201, type=resource)", b.status === 201 && (b.json?.resource as { type: string }).type === "resource");
  const login = await fetch(BASE + "/dav/cal/", { method: "PROPFIND", headers: { Authorization: "Basic " + Buffer.from(`${ROOM}:`).toString("base64") } });
  check("resource principal cannot log in (no password)", login.status === 401);
  const cal = await dav(EMP, "PROPFIND", `/calendars/${ROOM}/default/`, undefined, { Depth: "0" });
  check("everyone can read the room calendar", cal.status === 207);

  // 2 accept
  const u1 = `res-a-${run}@caldav-hono`;
  await put(OPS, "default", u1, ics(u1, OPS, "20261210T100000Z", "20261210T110000Z", [ROOM]));
  const m1 = await master(OPS, "default", u1);
  check("free room -> master shows ACCEPTED", ps(m1, `${ROOM}@example.test`) === "ACCEPTED", String(ps(m1, `${ROOM}@example.test`)));
  check("room holds a copy", (await roomCopy(ROOM, u1)).status === 200);
  const inbox = await dav(OPS, "REPORT", `/calendars/${OPS}/inbox/`, '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>');
  check("organizer inbox got METHOD:REPLY from the room", inbox.body.includes("METHOD:REPLY") && inbox.body.includes(`${ROOM}@example.test`));

  // 3 overlap -> declined
  const u2 = `res-b-${run}@caldav-hono`;
  await put(EMP, "default", u2, ics(u2, EMP, "20261210T103000Z", "20261210T113000Z", [ROOM]));
  const m2 = await master(EMP, "default", u2);
  check("overlapping invite -> DECLINED", ps(m2, `${ROOM}@example.test`) === "DECLINED", String(ps(m2, `${ROOM}@example.test`)));
  check("declined leaves no copy in the room", (await roomCopy(ROOM, u2)).status === 404);

  // 4 adjacent
  const u3 = `res-c-${run}@caldav-hono`;
  await put(EMP, "default", u3, ics(u3, EMP, "20261210T110000Z", "20261210T120000Z", [ROOM]));
  check("back-to-back slot -> ACCEPTED", ps(await master(EMP, "default", u3), `${ROOM}@example.test`) === "ACCEPTED");

  // 5 move away, retry
  await put(OPS, "default", u1, ics(u1, OPS, "20261211T100000Z", "20261211T110000Z", [ROOM]));
  check("moved booking stays ACCEPTED (no self-conflict)", ps(await master(OPS, "default", u1), `${ROOM}@example.test`) === "ACCEPTED");
  await put(EMP, "default", u2, ics(u2, EMP, "20261210T103000Z", "20261210T113000Z", [ROOM]));
  const m2b = await master(EMP, "default", u2);
  check("slot freed by the move: retry still conflicts with adjacent booking u3 (10:30-11:30 vs 11:00-12:00)", ps(m2b, `${ROOM}@example.test`) === "DECLINED");
  await put(EMP, "default", u2, ics(u2, EMP, "20261210T090000Z", "20261210T100000Z", [ROOM]));
  check("retry in the freed 09:00-10:00 slot -> ACCEPTED", ps(await master(EMP, "default", u2), `${ROOM}@example.test`) === "ACCEPTED");

  // 6 too long, and person+room both accept
  const u4 = `res-d-${run}@caldav-hono`;
  await put(OPS, "default", u4, ics(u4, OPS, "20261215T090000Z", "20261215T130000Z", [ROOM]));
  check("4h > maxMinutes(120) -> DECLINED", ps(await master(OPS, "default", u4), `${ROOM}@example.test`) === "DECLINED");
  const u5 = `res-e-${run}@caldav-hono`;
  await put(OPS, "default", u5, ics(u5, OPS, "20261216T090000Z", "20261216T100000Z", [ROOM, EMP]));
  const empCopy = (await dav(EMP, "GET", `/calendars/${EMP}/default/${copyFileName(u5)}`)).body;
  await put(EMP, "default", copyFileName(u5).slice(0, -4), empCopy.replace(/(ATTENDEE[^\r\n]*emp-001@example.test)/, (l) => l.replace("NEEDS-ACTION", "ACCEPTED")));
  const m5 = await master(OPS, "default", u5);
  check("room ACCEPTED and person ACCEPTED coexist", ps(m5, `${ROOM}@example.test`) === "ACCEPTED" && ps(m5, `${EMP}@example.test`) === "ACCEPTED", `${ps(m5, `${ROOM}@example.test`)}/${ps(m5, `${EMP}@example.test`)}`);

  // 7 policy + approval
  const u6 = `res-f-${run}@caldav-hono`;
  await put(EMP, "default", u6, ics(u6, EMP, "20261217T090000Z", "20261217T100000Z", [PROJ]));
  check("reservableBy=[ops-001]: emp -> DECLINED", ps(await master(EMP, "default", u6), `${PROJ}@example.test`) === "DECLINED");
  const u7 = `res-g-${run}@caldav-hono`;
  await put(OPS, "default", u7, ics(u7, OPS, "20261217T090000Z", "20261217T100000Z", [PROJ]));
  check("approval=approver: TENTATIVE and slot held", ps(await master(OPS, "default", u7), `${PROJ}@example.test`) === "TENTATIVE" && (await roomCopy(PROJ, u7)).status === 200);
  const ap = await admin("POST", `/resources/${PROJ}/bookings/${encodeURIComponent(u7)}/approve`);
  check("approve -> 200 and master ACCEPTED", ap.status === 200 && ps(await master(OPS, "default", u7), `${PROJ}@example.test`) === "ACCEPTED");

  // 8 direct write guard
  await admin("PUT", `/calendars/${ROOM}/default/acl/${DRV}`, { access: "write" });
  const du = `res-h-${run}@caldav-hono`;
  const direct = await dav(DRV, "PUT", `/calendars/${ROOM}/default/${du}.ics`, ics(du, DRV, "20261211T103000Z", "20261211T104500Z", []));
  check("ACL writer overlapping direct write -> 409", direct.status === 409, String(direct.status));
  const direct2 = await dav(DRV, "PUT", `/calendars/${ROOM}/default/${du}.ics`, ics(du, DRV, "20261211T120000Z", "20261211T130000Z", []));
  check("ACL writer non-overlapping direct write -> 201", direct2.status === 201, String(direct2.status));

  // 9 recurring
  const u8 = `res-i-${run}@caldav-hono`;
  await put(OPS, "default", u8, ics(u8, OPS, "20270105T090000Z", "20270105T100000Z", [ROOM], ["RRULE:FREQ=WEEKLY;COUNT=4"]));
  check("weekly series -> ACCEPTED", ps(await master(OPS, "default", u8), `${ROOM}@example.test`) === "ACCEPTED");
  const u9 = `res-j-${run}@caldav-hono`;
  await put(EMP, "default", u9, ics(u9, EMP, "20270119T093000Z", "20270119T103000Z", [ROOM]));
  check("single event on the 3rd occurrence -> DECLINED", ps(await master(EMP, "default", u9), `${ROOM}@example.test`) === "DECLINED");
  const u10 = `res-k-${run}@caldav-hono`;
  await put(EMP, "default", u10, ics(u10, EMP, "20270112T110000Z", "20270112T120000Z", [ROOM]));
  check("single event between occurrences -> ACCEPTED", ps(await master(EMP, "default", u10), `${ROOM}@example.test`) === "ACCEPTED");

  // 10 free-busy + release
  const fb = await dav(EMP, "REPORT", `/calendars/${ROOM}/default/`, '<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:time-range start="20261210T000000Z" end="20261212T000000Z"/></C:free-busy-query>');
  check("free-busy lists the two 12-10 bookings (09-10, 11-12) and not the gap", /20261210T090000Z\/20261210T100000Z,\s*20261210T110000Z\/20261210T120000Z/.test(fb.body.replace(/\r?\n /g, "")), JSON.stringify(fb.body.slice(fb.body.indexOf("FREEBUSY"), fb.body.indexOf("FREEBUSY") + 140)));
  const del = await dav(EMP, "DELETE", `/calendars/${EMP}/default/${u3}.ics`);
  check("organizer DELETE 204", del.status === 204);
  check("room copy removed on delete", (await roomCopy(ROOM, u3)).status === 404);
  const u11 = `res-l-${run}@caldav-hono`;
  await put(OPS, "default", u11, ics(u11, OPS, "20261210T110000Z", "20261210T120000Z", [ROOM]));
  check("slot reusable after delete -> ACCEPTED", ps(await master(OPS, "default", u11), `${ROOM}@example.test`) === "ACCEPTED");
} catch (e) {
  console.error(e); failures += 1;
} finally {
  server.kill();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "VERIFY-RESOURCE: ALL PASS" : `VERIFY-RESOURCE: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
