# Project Overview

## Project
- Name: bmad-ui
- Repository Type: single-part web application
- Primary Language: TypeScript/JavaScript
- Documentation Scan Mode: initial_scan
- Scan Level: exhaustive

## Executive Summary
This repository hosts a dashboard UI used to monitor and operate BMAD story workflows. The codebase centers on the web UI at _bmad-ui (React + Vite + TanStack Router), which triggers orchestration actions through dev-server API endpoints. An earlier Node.js orchestration utility at _bmad-ui/bmad-orchestrator is no longer part of the tree; the orchestrator documentation in docs/ is kept as historical reference.

## Parts

### bmad-ui
- Path: _bmad-ui
- Classification: web
- Stack: React 19, TypeScript, Vite 7, TanStack Router
- Responsibility: Visualize sprint/runtime state and trigger orchestration actions via API endpoints.

## Key Entry Points
- Web app bootstrap: _bmad-ui/src/main.tsx
- Web routes root: _bmad-ui/src/routes/__root.tsx

## Tech Stack Summary
| Category | Technology | Version | Evidence |
|---|---|---|---|
| Frontend runtime | React | 19.2.0 | _bmad-ui/package.json |
| Router | @tanstack/react-router | 1.168.15 | _bmad-ui/package.json |
| Build tool | Vite | 7.1.7 | _bmad-ui/package.json |
| Language tooling | TypeScript | 5.9.2 | _bmad-ui/package.json |
| Testing | Vitest | 4.0.1 | _bmad-ui/package.json |

## Related Documentation
- Architecture: architecture-bmad-ui.md (architecture-bmad-orchestrator.md is historical — orchestrator no longer in the tree)
- Source tree: source-tree-analysis.md
- API contracts: api-contracts-bmad-ui.md
- Data models: data-models-bmad-ui.md
- Components: component-inventory-bmad-ui.md
- Development: [../DEVELOPMENT.md](../DEVELOPMENT.md) (development-guide-bmad-orchestrator.md is historical — orchestrator no longer in the tree)
- Deployment: [../DEPLOYMENT.md](../DEPLOYMENT.md)
- Integration: integration-architecture.md
