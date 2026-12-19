# syntax=docker/dockerfile:1.7

# Bun installs the dependencies and runs the build. The image itself runs on Node.js.
# The digest names the multi-platform image index, so it covers linux/amd64 and linux/arm64.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun

FROM node:24-bookworm-slim AS build

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

WORKDIR /app

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

COPY package.json bun.lock ./
COPY scripts/bunLock.mjs scripts/check-trusted-dependencies.mjs scripts/
# The check stops the build before Bun runs the install script of an unreviewed version.
RUN bun scripts/check-trusted-dependencies.mjs && bun install --frozen-lockfile

COPY . .
# `bun install --production` leaves installed devDependencies in place, so remove them first.
RUN bun run build \
  && rm -rf node_modules \
  && bun install --frozen-lockfile --production \
  && bun pm cache rm

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
  PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
  PLAYWRIGHT_MCP_BROWSER=chromium \
  PLAYWRIGHT_MCP_HEADLESS=true \
  PLAYWRIGHT_MCP_OUTPUT_DIR=/app/output

WORKDIR /app

COPY --from=build /app/package.json /app/bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/lib ./lib
COPY --from=build /app/skills ./skills
COPY --from=build /app/cli.js ./cli.js
COPY --from=build /app/index.js ./index.js
COPY --from=build /app/index.d.ts ./index.d.ts
COPY --from=build /app/config.d.ts ./config.d.ts
COPY --from=build /app/README.md ./README.md
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/NOTICE.md ./NOTICE.md

RUN node ./node_modules/playwright-core/cli.js install --with-deps chromium \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system mcp \
  && useradd --system --gid mcp --create-home --shell /usr/sbin/nologin mcp \
  && mkdir -p /app/output /ms-playwright \
  && chown -R mcp:mcp /app /ms-playwright /home/mcp

USER mcp

EXPOSE 8931

# No image HEALTHCHECK: the default stdio mode opens no HTTP listener to probe.
# The HTTP service in docker-compose.yaml defines its own healthcheck.

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "node", "cli.js", "--no-sandbox"]
