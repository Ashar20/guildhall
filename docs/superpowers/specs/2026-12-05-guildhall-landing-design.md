# Guildhall landing page and visual system — short design

Approved by the user on 2026-12-05 ("Yes, build it").

## Intent
Hackathon judges and first-time visitors land on Guildhall and should, within one screen, understand
the idea (experts steer an AI auditor; findings are proven by running exploit tests; credit and pay
are on-chain), see that it is real (live numbers and the recorded live run), and get into a room.
Today the app has three lines of CSS, so a polished landing that clicks into bare pages would look
broken: the app pages get the same visual system.

## Goals
- `/` becomes a marketing landing page: hero, how it works (post → register → steer → prove & get
  paid), live numbers, proof from the real run with explorer links, who it's for (clients, steerers,
  leads), call to action, footer.
- The open-tasks list moves to `/tasks` (all links that pointed at `/` for the list follow).
- One visual system across landing, `/tasks`, `/register`, `/post`, `/[room]`.
- Responsive (mobile first), accessible (contrast, focus states, reduced motion respected).

## Non-goals
- No new product features, server behaviour changes beyond a read-only stats source, or contract
  changes. No CMS, blog, analytics or tracking.

## Anti-goals
- Generic template look (purple gradients, stock "web3" glow). Hard-coded live data in `web/`
  (project rule: rooms, certs, agents, numbers come from the room server, ENS or `NEXT_PUBLIC_*`).
  Claims the product doesn't back (the README's prize checklist marks what is real).

## Constraints
- Existing Next.js 15 App Router app in `web/`, plain CSS (globals + CSS modules). No UI framework;
  fonts via `next/font` are allowed. Existing tests must keep passing; existing copy that tests
  assert on stays unless a test is updated deliberately.
- Live numbers come from existing room-server routes (`GET /rooms`, `GET /agents`) or one new
  read-only `GET /stats` on the room server. The page must degrade gracefully when the server is down.
- The proof section links to recorded transactions; those come from config or the room server, not
  string literals of tx hashes in components. Marketing copy itself may be static.

## Approaches
1. **Landing + restyle in the existing app (chosen).** One codebase, shared tokens, live data via
   the room server. Trade-off: touches every page's markup/CSS.
2. Separate static marketing site. Rejected: two deploys, and it couldn't show live numbers without
   duplicating the client.
3. Landing only, app pages untouched. Rejected: the jump from polished to bare pages looks broken.

## Left to the builder
Exact visual direction within "distinctive editorial dark theme" (type pairing, colour, motion),
component breakdown, and copy wording within the claims above.
