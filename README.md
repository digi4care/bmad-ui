# BMAD UI

Visual companion for BMAD agentic development workflows.

BMAD UI is a React-based web application that provides real-time visibility into AI agent orchestration, sprint progress tracking, and workflow management. It serves as the visual interface for the BMAD (Build Manage Analyze Deploy) multi-agent system.

## Features

- **Workflow Monitoring**: Real-time tracking of agentic workflows and task execution
- **Sprint Management**: Visual sprint progress tracking with story and epic analytics
- **Session Analytics**: Comprehensive analytics for agent sessions and interactions
- **Responsive Design**: Modern dark-themed UI optimized for developer workflows

## Run as a local service

The global build can open any local project directory, including an empty greenfield directory. It does not install or initialize BMAD in that project. Requires Node.js 24 or 26+; Node.js 25 is unsupported.

From a source checkout:

```sh
cd _bmad-ui
pnpm install --frozen-lockfile
pnpm run build:global
cd ..
node bin/bmad-ui.mjs start
```

Open the printed loopback URL. Use **Choose another project** to enter a project path. Project selection and app/session data stay in the OS user-data directory, not in the selected project. `node bin/bmad-ui.mjs status` reports service status; `node bin/bmad-ui.mjs stop` requests a graceful stop.

This source-checkout workflow is not a packaged GitHub Release installer. The native directory-picker implementation and release artifact format remain open.

## Documentation

- [Development Guide](DEVELOPMENT.md) — local setup, app commands, quality checks, and dependency updates
- [Deployment Guide](DEPLOYMENT.md) — deployment options and maintainer setup
- [Contributing](.github/CONTRIBUTING.md) — how to contribute, including docs-only changes
- [Project Documentation](docs/index.md) — architecture, API contracts, data models, and operations
- [Troubleshooting](docs/troubleshooting.md) — common local, CI, secrets, and deployment failures
- [License](LICENSE) — MIT

## Origin and Maintenance

BMAD UI originates from the [original bmad-ui project](https://github.com/lorenzogm/bmad-ui) by lorenzogm. This repository is its standalone continuation.

Maintained by Chris Engelhard — GitHub [@digi4care](https://github.com/digi4care).

## Support

- [Open an issue](https://github.com/digi4care/bmad-ui/issues) for bugs and feature requests; ask questions in [GitHub Discussions](https://github.com/digi4care/bmad-ui/discussions)
- See [Troubleshooting](docs/troubleshooting.md) for a matrix of common failures with symptoms, causes, and resolution steps
