/** Tiny helpers shared by the scripts: required env vars and progress lines. */
export const env = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`missing ${k} in .env`);
  return v;
};
export const exists = (what: string) => console.log(`exists: ${what}`);
export const done = (what: string) => console.log(`done:   ${what}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
