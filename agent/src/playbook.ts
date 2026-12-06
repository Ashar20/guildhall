/**
 * The learning loop. When a steer is PROVEN right (its exploit test passed), it becomes a lesson.
 * Lessons are injected into every future audit, so the agent catches that class of bug on its own.
 * Only outcome-verified steers can become lessons: a bribed steerer can't poison the playbook.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { mongoDb, mongoUri } from "./mongo.js";

export type Lesson = {
  id: number;
  rule: string;          // e.g. "In withdraw-style functions, check for external calls before state updates (reentrancy)."
  learnedFrom: string;   // ENS cert name of the steerer, e.g. "alice.certified.guildhall.eth"
  jobId: string;
  pocFile: string;
  status: "probation" | "active";
  hits: number;          // times it led to a proven finding since being added
  inheritedFrom?: string; // the parent agent's ENS name this lesson was copied from
};

const LEGACY_FILE = () => path.resolve(process.env.PLAYBOOK_FILE ?? path.join(import.meta.dirname, "../playbook.json"));
export const PLAYBOOK_DIR = process.env.PLAYBOOK_DIR ?? path.join(import.meta.dirname, "../playbooks");

// Read lazily so tests (and callers) can point the env at another dir after import.
const playbookDir = () => path.resolve(process.env.PLAYBOOK_DIR ?? PLAYBOOK_DIR);
const fileFor = (agent?: string) => (agent ? path.join(playbookDir(), `${agent}.json`) : LEGACY_FILE());

async function saveFile(book: Lesson[], agent?: string) {
  const file = fileFor(agent);
  await mkdir(path.dirname(file), { recursive: true });
  // atomic: a crash never leaves a truncated playbook that "exists"
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(book, null, 2));
  await rename(tmp, file);
}

async function readFileBook(agent?: string): Promise<Lesson[] | undefined> {
  try {
    return JSON.parse(await readFile(fileFor(agent), "utf8"));
  } catch {
    return undefined;
  }
}

// With MONGODB_URI set, playbooks live in the `playbooks` collection: { _id: agent name ("" for the legacy book), lessons }.
type BookDoc = { _id: string; lessons: Lesson[]; updatedAt: Date };
const books = async () => (await mongoDb()).collection<BookDoc>("playbooks");

async function save(book: Lesson[], agent?: string) {
  if (!mongoUri()) return saveFile(book, agent);
  await (await books()).replaceOne({ _id: agent ?? "" }, { lessons: book, updatedAt: new Date() }, { upsert: true });
}

/** The stored book, or undefined if there is none. In MongoDB mode a book missing there is read from its file (seed writes files) and copied in. */
async function readBook(agent?: string): Promise<Lesson[] | undefined> {
  if (!mongoUri()) return readFileBook(agent);
  const doc = await (await books()).findOne({ _id: agent ?? "" });
  if (doc) return doc.lessons;
  const fromFile = await readFileBook(agent);
  if (fromFile) await save(fromFile, agent);
  return fromFile;
}

export async function loadPlaybook(agent?: string): Promise<Lesson[]> {
  return (await readBook(agent)) ?? [];
}

export async function addLesson(l: Omit<Lesson, "id" | "status" | "hits">, agent?: string): Promise<Lesson> {
  const book = await loadPlaybook(agent);
  const lesson: Lesson = { ...l, id: book.length + 1, status: "probation", hits: 0 };
  book.push(lesson);
  await save(book, agent);
  return lesson;
}

/** A lesson that helps on later jobs graduates from probation. */
export async function recordHit(id: number, agent?: string) {
  const book = await loadPlaybook(agent);
  const l = book.find((x) => x.id === id);
  if (!l) return;
  l.hits += 1;
  if (l.hits >= 2) l.status = "active";
  await save(book, agent);
}

/** Fingerprint published in the agent's ENS record (guild.playbook) so anyone can see its version. */
export async function playbookHash(agent?: string): Promise<string> {
  const book = await loadPlaybook(agent);
  return "0x" + createHash("sha256").update(JSON.stringify(book)).digest("hex");
}

/** A child agent starts with its parent's lessons. Never overwrites an existing playbook. Returns the count copied. */
export async function copyPlaybook(from: string, to: string): Promise<number> {
  if (await readBook(to)) return 0;
  const book = (await loadPlaybook(from)).map(
    ({ id, rule, learnedFrom, jobId, pocFile, status, hits }): Lesson => ({
      id, rule, learnedFrom, jobId, pocFile, status, hits, inheritedFrom: from,
    }),
  );
  if (book.length === 0) return 0;
  await save(book, to);
  return book.length;
}

export type Teacher = { certName: string; lessons: number; inherited: number };

/** Who taught this agent: lessons grouped by steerer, most lessons first. */
export function teachersOf(book: Lesson[]): Teacher[] {
  const by = new Map<string, Teacher>();
  for (const l of book) {
    const t = by.get(l.learnedFrom) ?? { certName: l.learnedFrom, lessons: 0, inherited: 0 };
    t.lessons += 1;
    if (l.inheritedFrom) t.inherited += 1;
    by.set(l.learnedFrom, t);
  }
  return [...by.values()].sort((a, b) => b.lessons - a.lessons || a.certName.localeCompare(b.certName));
}

export const formatLessons = (book: Lesson[]) =>
  book.length === 0
    ? "(no lessons yet)"
    : book.map((l) => `#${l.id} [${l.status}] ${l.rule} (learned from ${l.learnedFrom}, job ${l.jobId})`).join("\n");
