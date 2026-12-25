FROM node:22-bookworm@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f AS node
FROM python:3.12-bookworm@sha256:4209fae09a3e20afd863e528bfddc235da5fd5977983e1996cd54cc9a72e6267 AS base
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
WORKDIR /opt/bench
COPY docker/package.json docker/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npx playwright install --with-deps chromium
RUN useradd -m -u 1000 bench && mkdir -p /opt/bench/workspace /artifacts && chown -R bench:bench /opt/bench/workspace /artifacts
WORKDIR /opt/bench/workspace
USER bench

FROM base AS agent-deps
USER root
COPY agents/requirements.txt /tmp/agent-requirements.txt
RUN python -m venv /opt/agent-venv && /opt/agent-venv/bin/pip install --no-cache-dir -r /tmp/agent-requirements.txt && /opt/agent-venv/bin/pip check
RUN apt-get update && apt-get install -y --no-install-recommends tmux procps
ENV PATH="/opt/agent-venv/bin:${PATH}" PYTHONUNBUFFERED=1
USER bench

FROM base AS validation
COPY src /opt/bench/src
COPY templates /opt/bench/templates
COPY agents/run_openhands.py agents/export_workspace.py /opt/bench/agents/

FROM agent-deps AS agent
USER root
RUN find /opt/playwright -type f -path '*/chrome-linux*/chrome' -exec ln -s {} /usr/local/bin/chromium \;
USER bench
COPY src /opt/bench/src
COPY templates /opt/bench/templates
COPY agents/run_openhands.py agents/export_workspace.py /opt/bench/agents/

FROM validation AS claude
USER root
RUN npm install -g @anthropic-ai/claude-code@2.1.187 && claude --version
COPY agents/run_claude.py agents/claude_hook.py agents/protocol_bridge.py /opt/bench/agents/
USER bench
