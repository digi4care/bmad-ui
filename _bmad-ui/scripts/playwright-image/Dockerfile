FROM mcr.microsoft.com/playwright:v1.65.2-noble

USER root

ARG NODE_VERSION=24.24.0

# Preserve the pinned Playwright/browser layer, but replace Node 26 with the
# repo-supported Node 24 runtime required by ssh2's native crypto addon.
# Noble ships Python 3.12, which requires node-gyp 10 or newer.
RUN set -eux; \
    rm -f /etc/apt/sources.list.d/nodesource.list; \
    apt-get update; \
    apt-get remove -y nodejs; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        build-essential \
        ca-certificates \
        curl \
        python3; \
    case "$(dpkg --print-architecture)" in \
        amd64) node_arch=x64; node_sha256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;; \
        arm64) node_arch=arm64; node_sha256=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;; \
        *) echo "Unsupported Node.js build architecture" >&2; exit 1 ;; \
    esac; \
    archive="node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"; \
    curl -fsSLo "/tmp/${archive}" \
        "https://nodejs.org/dist/v${NODE_VERSION}/${archive}"; \
    printf '%s  %s\n' "$node_sha256" "/tmp/${archive}" | sha256sum --check -; \
    tar -xzf "/tmp/${archive}" --strip-components=1 -C /usr/local; \
    ln -sf /usr/local/bin/node /usr/bin/node; \
    ln -sf /usr/local/bin/node /usr/bin/nodejs; \
    export PATH="/usr/local/bin:${PATH}"; \
    test "$(node --version)" = "v${NODE_VERSION}"; \
    npm install --global --no-audit --no-fund node-gyp@10.3.1; \
    apt-get clean; \
    rm -f "/tmp/${archive}"; \
    rm -rf /var/lib/apt/lists/*

ENV PATH="/usr/local/bin:${PATH}"
ENV PYTHON=/usr/bin/python3
