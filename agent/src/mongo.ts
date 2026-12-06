/**
 * Optional MongoDB persistence. With MONGODB_URI set, the room store and the playbooks live in MongoDB (so a redeploy
 * or a new host keeps every room); without it they stay in files. Agent keys never go here: they stay in the
 * encrypted key file.
 *
 * MONGODB_DB names the database (default: the one in the URI, else "guildhall").
 */
import { MongoClient, type Db } from "mongodb";

let client: MongoClient | undefined;
let db: Promise<Db> | undefined;

export const mongoUri = (): string | undefined => process.env.MONGODB_URI?.trim() || undefined;

/** The shared database handle; connects on first use. Throws if MONGODB_URI is unset. */
export function mongoDb(): Promise<Db> {
  const uri = mongoUri();
  if (!uri) throw new Error("MONGODB_URI is not set");
  if (!db) {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
    const c = client;
    const name = process.env.MONGODB_DB?.trim() || uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/)?.[1] || "guildhall";
    db = c.connect().then(() => c.db(decodeURIComponent(name)));
    // A failed connect is retried on the next call instead of being cached.
    db.catch(() => { db = undefined; client = undefined; });
  }
  return db;
}

/** Closes the shared client (tests, scripts that must exit). */
export async function closeMongo(): Promise<void> {
  const c = client;
  client = undefined; db = undefined;
  await c?.close();
}

/** "user:pass@" in a URI, hidden for logs. */
export const redactUri = (uri: string): string => uri.replace(/\/\/[^@/]*@/, "//***@");
