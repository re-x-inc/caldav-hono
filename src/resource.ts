// Resource calendars (rooms / equipment): booking decision and the service
// functions shared by every protocol front (CalDAV today, JMAP later).
//
// Model (behaviour modelled on public descriptions of Nextcloud's room
// booking and Stalwart's resource accounts; no external code): a resource is
// a principal (res-NNN, no login) that is invited like a person. When the
// server delivers an invitation to it, the decision is
//   1. reservableBy   - organizer not allowed            -> DECLINED
//   2. maxMinutes     - any occurrence longer than limit  -> DECLINED
//   3. conflict       - a busy occurrence overlaps one already held
//                       (same UID ignored, so edits of a booking never
//                       collide with themselves)          -> DECLINED
//   4. approval=approver -> TENTATIVE (the slot is held, an approver decides)
//   5. otherwise                                          -> ACCEPTED
// The check and the write of the resource's copy are one transaction
// (store-sqlite putEventUnlessConflict), so two organizers racing for the
// same slot cannot both win. Declined invitations leave no copy behind.
//
// Type mapping follows RFC 9670 / JSCalendar: ROOM = "location",
// RESOURCE = "resource". The asset ledger owns what the resource *is*
// (asset_id); the calendar owns when it is taken.

import { expandCalendar } from "./recurrence.js";
import { setAttendeePartstat } from "./ical.js";
import {
  getResourceByAddress, putEventUnlessConflict, type Conflict, type ResourceRow,
} from "./store-sqlite.js";
import type { CalendarMeta, StoredEvent } from "./store.js";

export type { ResourceRow } from "./store-sqlite.js";

export interface BookingDecision {
  partstat: "ACCEPTED" | "DECLINED" | "TENTATIVE";
  reason?: "not-allowed" | "too-long" | "conflict";
  stored?: StoredEvent;
  conflicts?: Conflict[];
}

export function resourceForAddress(address: string): ResourceRow | null {
  return getResourceByAddress(address);
}

export function mayReserve(res: ResourceRow, username: string): boolean {
  return res.reservableBy.includes("*") || res.reservableBy.includes(username);
}

// Decide and, unless declined, store the resource's copy in `cal`.
export function decideBooking(
  res: ResourceRow, organizerUsername: string, uid: string,
  masterContent: string, cal: CalendarMeta, file: string,
): BookingDecision {
  if (!mayReserve(res, organizerUsername)) return { partstat: "DECLINED", reason: "not-allowed" };
  if (res.maxMinutes !== null) {
    const limit = res.maxMinutes * 60_000;
    for (const occ of expandCalendar(masterContent, null, null).occurrences) {
      if (!occ.transparent && !occ.cancelled && occ.end.getTime() - occ.start.getTime() > limit) {
        return { partstat: "DECLINED", reason: "too-long" };
      }
    }
  }
  const partstat = res.approval === "approver" ? "TENTATIVE" : "ACCEPTED";
  const copy = setAttendeePartstat(masterContent, res.address, partstat);
  const r = putEventUnlessConflict(cal, file, copy, uid);
  if ("conflicts" in r) return { partstat: "DECLINED", reason: "conflict", conflicts: r.conflicts };
  return { partstat, stored: r.stored };
}
