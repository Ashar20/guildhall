# Guildhall Landing Page and Visual System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A polished marketing landing page at `/`, the open-tasks list moved to `/tasks`, and one distinctive visual system applied to every page of `web/`.

**Architecture:** Design tokens and base styles live in `web/app/globals.css` (CSS custom properties) plus per-component CSS modules; fonts via `next/font`. The landing page is composed of small section components fed by a single live-data loader that calls the room server (`GET /stats`, new and read-only) and degrades to "—" placeholders when it is unreachable. App pages keep their logic and tests; only markup classes and styles change.

**Tech Stack:** Next.js 15 App Router, React, plain CSS + CSS modules, `next/font`, vitest + testing-library (web), node:test (agent).

**Spec:** docs/superpowers/specs/2026-12-05-guildhall-landing-design.md

## Global Constraints

- No hard-coded room, cert or agent data, live numbers, or tx hashes in `web/` components: they come from the room server, ENS or `NEXT_PUBLIC_*` config. Marketing copy may be static.
- No UI framework or component library; only `next/font` may be added.
- Claims must match what is real (README prize checklist): steers are proven by running exploit tests; scores live in ENS (`guild.score`); escrow pays on Tachi; the app is Sepolia testnet only.
- Responsive from 360 px wide; visible focus states; WCAG AA text contrast; animations disabled under `prefers-reduced-motion: reduce`.
- Avoid the generic template look: no purple/blue "web3" gradients or glow blobs.
- Existing web tests keep passing; copy they assert on stays unless the test is deliberately updated in the same task.
- `npm run typecheck`, `npm test` and `npm run build -w web` pass at the end of every task.

## Review Focus

1. Room server down or slow → landing still renders fully; live numbers show "—" and no error overlay (test in Task 1).
2. Zero rooms / zero findings → numbers show 0 and the proof section hides links it has no data for rather than rendering empty anchors (test in Task 1).
3. Narrow phone (360 px) → no horizontal scroll on any page; nav collapses (checked in Task 2's browser pass; CSS uses fluid widths).
4. Back-links and nav point at `/tasks` for the list, not `/` (test in Task 1 for nav; Task 2 updates the room page back-link and its test).
5. Keyboard-only visitor → every CTA and button reachable with visible focus (Task 2 style pass; a test asserts nav links are real anchors).

---

### Task 1: Visual system, landing page, `/tasks`, `GET /stats`

**Files:**
- Modify: `web/app/globals.css` (tokens: colours, type scale, spacing, radii, motion; base element styles), `web/app/layout.tsx` (fonts via `next/font`, `<SiteHeader>`/`<SiteFooter>`, metadata incl. Open Graph title/description)
- Create: `web/app/tasks/page.tsx` (the current home list, moved), `web/app/page.tsx` (replaced by the landing), `web/components/site/{SiteHeader,SiteFooter,Hero,HowItWorks,LiveNumbers,Proof,Audiences,CallToAction}.tsx` + CSS modules, `web/lib/stats.ts`, `web/test/landing.test.tsx`
- Modify: `agent/src/room-server.ts` (add `GET /stats`), `agent/test/server.test.ts`
- Modify: `web/lib/config.ts` only if a new `NEXT_PUBLIC_*` key is needed (e.g. explorer base URLs)

**Interfaces:**
- Produces (server): `GET /stats` → `{ rooms: number; open: number; paidOut: number; steerers: number; proven: number; credited: number; agents: number; lastRun?: { room: string; jobId: string; fundTx?: string; creditTx?: string; releaseTx?: string } }` computed from the room store (and the agent directory for `agents`); `lastRun` is the most recent paid-out room with whatever relay tx hashes the store recorded (omit missing fields).
- Produces (web): `fetchStats(base = config.roomServer): Promise<Stats | null>` in `web/lib/stats.ts` (null on network error, non-200 or timeout ≤ 3 s); explorer link builders read base URLs from config, defaulting to Sepolia Etherscan for ENS and to the documented Tachi lookup for Tachi txs (see README).
- Produces: route `/tasks` rendering exactly what `/` rendered before (the open-tasks list).

- [ ] **Step 1: Write failing tests.** `agent/test/server.test.ts`: `GET /stats` on an empty store → all counts 0, no `lastRun`; after a paid-out room with recorded txs → `paidOut: 1`, `lastRun.room` = that room. `web/test/landing.test.tsx`: renders the hero heading and a primary CTA linking to `/tasks` and one to `/register`; with `fetchStats` resolving `null` the numbers show "—" and nothing throws; with stats `{ rooms: 3, proven: 2, … }` the numbers show 3 and 2; with no `lastRun` the proof section renders no tx anchors; header nav has anchors to `/tasks`, `/post`, `/register`.
- [ ] **Step 2: Run** `npm test -w agent` and `npm test -w web` — expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Before designing, invoke the `frontend-design:frontend-design` skill and follow it; choose and state a specific direction (type pairing, palette, motion) that fits "proofs, not opinions" — editorial, confident, dark. Move the list to `/tasks`. Build the landing sections in the spec's order: hero ("Experts steer an AI auditor. Proofs, not opinions." or better wording with the same claim), how it works (post → register → steer → prove & get paid), live numbers, proof from the recorded run, audiences (clients, steerers, leads), call to action, footer (GitHub-free; testnet notice). Fetch stats on the client after mount so the page is static-renderable.
- [ ] **Step 4: Run** `npm run typecheck`, `npm test`, `npm run build -w web` — expected: all pass.
- [ ] **Step 5: Commit** `feat(web): landing page, visual system and /tasks; GET /stats`.

### Task 2: Apply the visual system to `/tasks`, `/register`, `/post`, `/[room]`

**Files:**
- Modify: `web/app/tasks/page.tsx`, `web/app/register/page.tsx`, `web/app/post/page.tsx`, `web/app/[room]/page.tsx`, `web/components/{Rules,RoleBadge,Presence,Feed,Playbook,SteerBox,Inbox,LeadControls,Identity,WalletBar,ChainGuard}.tsx` (+ CSS modules), tests only where copy/structure assertions must change.

**Interfaces:**
- Consumes: Task 1's tokens and `SiteHeader`/`SiteFooter` (rendered by the layout).

- [ ] **Step 1: Write failing test:** `web/test/room.test.tsx` asserts the room page back-link points at `/tasks` (it points at `/` today).
- [ ] **Step 2: Run** `npm test -w web` — expected: that test FAILS.
- [ ] **Step 3: Implement** the restyle with no logic changes: cards for task rows and rooms; a two-column room layout on wide screens (rules/role/presence/inbox beside the feed) that stacks on mobile; feed events with clear hierarchy (proven findings stand out, per the existing red emphasis, now in the palette); forms with labelled inputs, inline errors and disabled states; buttons in primary/secondary/danger variants; role badge styled per role.
- [ ] **Step 4: Run** `npm run typecheck`, `npm test`, `npm run build -w web` — expected: all pass. Then start the web app and check `/`, `/tasks`, `/register`, `/post` and a room page at 1280 px and 375 px wide with no horizontal scroll (report screenshots' paths or what you observed).
- [ ] **Step 5: Commit** `feat(web): apply the visual system to app pages`.
