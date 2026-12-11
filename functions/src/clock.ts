import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { DomainError } from "./errors.js";

const CLOCK_REF = "system/clock";

export function isLocalDemo(): boolean {
  return process.env.FUNCTIONS_EMULATOR === "true" || process.env.FIRESTORE_EMULATOR_HOST !== undefined;
}

export async function now(db: Firestore): Promise<Timestamp> {
  if (!isLocalDemo()) return Timestamp.now();
  const snap = await db.doc(CLOCK_REF).get();
  const controlled = snap.data()?.controlledNow as Timestamp | undefined;
  return controlled ?? Timestamp.now();
}

export async function setDemoClock(db: Firestore, iso: string): Promise<Timestamp> {
  if (!isLocalDemo()) {
    throw new DomainError("permission-denied", "The controlled clock is restricted to emulator/demo mode.");
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new DomainError("invalid-argument", "time must be a valid ISO timestamp.");
  const controlledNow = Timestamp.fromDate(date);
  await db.doc(CLOCK_REF).set({ controlledNow, updatedAt: Timestamp.now() });
  return controlledNow;
}
