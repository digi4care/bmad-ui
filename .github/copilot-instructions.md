# GitHub Copilot Instructions

## Project Overview

BMAD UI — a UI for monitoring BMAD multi-agent workflows, sprint progress, and AI agent sessions. Built as a single-page React app inside a monorepo.

## Key Files

- `_bmad-ui/src/app.tsx` — all components and page logic
- `_bmad-ui/src/styles.css` — all styles (dark theme, CSS variables)
- `_bmad-ui/src/types.ts` — shared TypeScript types
- `_bmad-output/planning-artifacts/` — BMAD artifact outputs (prd.md, architecture.md, epics.md, etc.)
- `_bmad-output/implementation-artifacts/` — spec files for development work
- `_bmad-output/project-context.md` — detailed AI rules (always read this)

## Always Read project-context.md First

Load `_bmad-output/project-context.md` before making any code changes. It contains critical rules for TypeScript, React, Tailwind, imports, and code quality.

## Tech Stack

- **React** 19.3.1 + **Vite** 8.4.1 + **TypeScript** 7.0.2
- **TanStack Router** — manual route tree registration in `src/routes/route-tree.ts`
- **Tailwind CSS** 4.3.5 via the Vite plugin
- **Vite+** (Oxlint + Oxfmt) for linting and formatting (NOT ESLint/Prettier)

## Design System — Critical Rules

The app uses a **dark space/tech theme**. All new UI MUST follow these rules:

### CSS Classes (existing, use these)
- `.panel` — card container with dark glass background, border, blur
- `.reveal` / `.delay-1` / `.delay-2` / `.delay-3` — entrance animations
- `.step-badge.step-done` — green completed badge
- `.step-badge.step-not-started` — gray pending badge
- `.icon-button.icon-button-play` — small play action button (green hover)
- `.icon-button.icon-button-delete` — small delete button (red hover)
- `.icon-glyph` — icon glyph inside icon buttons
- `.cta` — primary action button (teal background)
- `.ghost` — secondary action button (transparent)
- `.eyebrow` — small uppercase label in teal
- `.subtitle` — muted subtitle text

### CSS Variables (always use these, never hardcode colors)
```css
var(--text)            /* #e6edf4 — main text */
var(--muted)           /* #a6b9c8 — muted/secondary text */
var(--highlight)       /* #2ec4b6 — teal accent */
var(--highlight-2)     /* #ff9f1c — amber accent */
var(--panel)           /* rgba(10,19,29,0.88) — panel background */
var(--panel-border)    /* rgba(151,177,205,0.28) — panel border */
var(--status-done)     /* #2ec4b6 */
var(--status-progress) /* #22c55e */
var(--status-ready)    /* #f59e0b */
var(--status-backlog)  /* #6b7280 */
```

### Forbidden Patterns
- ❌ Never use inline `style={{ backgroundColor: '...' }}` with hardcoded colors
- ❌ Never use light backgrounds (white, light gray) — this is a dark theme app
- ❌ Never use `useEffect` for data fetching — use TanStack Query
- ❌ Never add new custom CSS classes without checking if an existing class works

### Good Patterns
- ✅ Use existing `.step-badge` variants for status indicators
- ✅ Use `var(--muted)` for secondary text
- ✅ Use `var(--highlight)` for accent colors
- ✅ Use `border: 1px solid rgba(151, 177, 205, 0.22)` for subtle borders
- ✅ Use `background: rgba(2, 10, 16, 0.66)` for dark inner containers

## Code Style

- Named functions (not arrow function consts) for components
- `import type { ... }` for type-only imports
- `Number.isNaN()`, `Number.parseInt()`, `Number.parseFloat()` — enforced by Oxlint
- Magic numbers as named `const` at top of file
- No default exports

## Build & Quality

```bash
cd _bmad-ui
pnpm run check    # lint/format + types + tests + build
```

## Git and PR Safety

Follow the root `AGENTS.md` and `.github/CONTRIBUTING.md` for branch, worktree, commit, push, and merge decisions. Running a BMAD workflow does not itself authorize Git or issue-tracker mutations.

## App Verification with agent-browser

After making UI changes, verify the app works using [agent-browser](https://github.com/vercel-labs/agent-browser):

```bash
# 1. Start the dev server (if not already running)
cd _bmad-ui && npm run dev &

# 2. Open the app and take a snapshot to check for errors
agent-browser open http://localhost:5173
agent-browser snapshot -i

# 3. Check for JavaScript errors
agent-browser errors

# 4. Navigate to key pages and verify rendering
agent-browser open http://localhost:5173/epics && agent-browser snapshot -i
agent-browser open http://localhost:5173/analytics && agent-browser snapshot -i

# 5. Close when done
agent-browser close
```

### What to check
- No JavaScript errors in `agent-browser errors`
- Home page shows "Overview" heading (not stuck on "Loading BMAD UI...")
- Sessions table renders with all sessions visible
- Navigation links (Home, Epics, Analytics) are present and functional

### Installation (one-time)
```bash
npm install -g agent-browser
agent-browser install   # Downloads Chrome for Testing
```

## Session Analytics Data

`_bmad-ui/agents/agent-sessions.json` is generated local analytics. Preserve the local file; do not edit it manually, stage it, or commit it. The sync tooling is in `_bmad-ui/scripts/sync-sessions.mjs`; use its documented commands only when needed.
