/**
 * The learning loop. When a steer is PROVEN right (its exploit test passed), it becomes a lesson.
 * Lessons are injected into every future audit, so the agent catches that class of bug on its own.
 * Only outcome-verified steers can become lessons: a bribed steerer can't poison the playbook.
 */
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

export type Lesson = {
  id: number;
  rule: string;          // e.g. "In withdraw-style functions, check for external calls before state updates (reentrancy)."
  learnedFrom: string;   // ENS cert name of the steerer, e.g. "alice.certified.guildhall.eth"
  jobId: string;
  pocFile: string;
  status: "probation" | "active";
  hits: number;          // times it led to a proven finding since being added
};

const FILE = path.resolve(process.env.PLAYBOOK_FILE ?? path.join(import.meta.dirname, "../playbook.json"));

export async function loadPlaybook(): Promise<Lesson[]> {
  try {
    return JSON.parse(await readFile(FILE, "utf8"));
  } catch {
    return [];
  }
}

export async function addLesson(l: Omit<Lesson, "id" | "status" | "hits">): Promise<Lesson> {
  const book = await loadPlaybook();
  const lesson: Lesson = { ...l, id: book.length + 1, status: "probation", hits: 0 };
  book.push(lesson);
  await writeFile(FILE, JSON.stringify(book, null, 2));
  return lesson;
}

/** A lesson that helps on later jobs graduates from probation. */
export async function recordHit(id: number) {
  const book = await loadPlaybook();
  const l = book.find((x) => x.id === id);
  if (!l) return;
  l.hits += 1;
  if (l.hits >= 2) l.status = "active";
  await writeFile(FILE, JSON.stringify(book, null, 2));
}

/** Fingerprint published in the agent's ENS record (guild.playbook) so anyone can see its version. */
export async function playbookHash(): Promise<string> {
  const book = await loadPlaybook();
  return "0x" + createHash("sha256").update(JSON.stringify(book)).digest("hex");
}

export const formatLessons = (book: Lesson[]) =>
  book.length === 0
    ? "(no lessons yet)"
    : book.map((l) => `#${l.id} [${l.status}] ${l.rule} (learned from ${l.learnedFrom}, job ${l.jobId})`).join("\n");
