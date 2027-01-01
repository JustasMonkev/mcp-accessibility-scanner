#!/usr/bin/env bash
set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-mcp-accessibility-scanner:test}"
PORT="${MCP_DOCKER_SMOKE_PORT:-18931}"
CONTAINER_NAME="mcp-a11y-smoke-${RANDOM}-${RANDOM}"
response_file="$(mktemp)"

cleanup() {
  rm -f "$response_file"
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "[docker-smoke] Building ${IMAGE_TAG}"
docker build -t "${IMAGE_TAG}" --output type=image,compression=uncompressed .

echo "[docker-smoke] Verifying CLI version"
version_output="$(docker run --rm "${IMAGE_TAG}" --version)"
if [[ "${version_output}" != Version* ]]; then
  echo "[docker-smoke] Unexpected --version output: ${version_output}"
  exit 1
fi

echo "[docker-smoke] Verifying the stdio-default image declares no HTTP healthcheck"
image_healthcheck="$(docker image inspect -f '{{json .Config.Healthcheck}}' "$IMAGE_TAG")"
if [[ "$image_healthcheck" != "null" ]]; then
  echo "[docker-smoke] The image must not probe HTTP by default (stdio opens no listener): $image_healthcheck"
  exit 1
fi

echo "[docker-smoke] Verifying non-root user and nested init startup"
test "$(docker run --rm --entrypoint id "$IMAGE_TAG" -un)" = mcp
docker run --rm --init "$IMAGE_TAG" --version >/dev/null

echo "[docker-smoke] Verifying stdio startup"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"docker-smoke","version":"1.0.0"}}}' |
  timeout 30s docker run --rm -i "$IMAGE_TAG" |
  node --input-type=module -e '
import { createInterface } from "node:readline";
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message?.jsonrpc !== "2.0" || "error" in message)
    throw new Error(`Invalid MCP message: ${line}`);
  if (typeof message.method === "string" && !("id" in message) && !("result" in message) &&
      (!("params" in message) || (message.params !== null && typeof message.params === "object")))
    continue;
  const version = message.result?.protocolVersion;
  if (initialized || message.id !== 1 || "method" in message || typeof version !== "string" || !version.trim())
    throw new Error(`Unexpected MCP initialize response: ${line}`);
  initialized = true;
}
if (!initialized) throw new Error("No MCP initialize response over stdio");
'

echo "[docker-smoke] Verifying Chromium launch inside container"
docker run --rm --entrypoint node "${IMAGE_TAG}" --input-type=module -e "import { chromium } from 'playwright-core'; const browser = await chromium.launch({ headless: true, chromiumSandbox: false }); await browser.close(); console.log('chromium-ok');"

echo "[docker-smoke] Reading the HTTP healthcheck from docker-compose.yaml"
health_cmd_script="$(cat <<'NODE'
let input = '';
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  const service = JSON.parse(input).services['mcp-accessibility-scanner'];
  if (!service.ports?.length || service.ports.some(port => !['127.0.0.1', '::1'].includes(port.host_ip)))
    throw new Error('Every published MCP service port must bind only to loopback');
  const [form, ...args] = service.healthcheck.test;
  if (form !== 'CMD')
    throw new Error(`Expected an exec-form CMD healthcheck, got ${form}`);
  console.log(args.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' '));
});
NODE
)"
health_cmd="$(docker compose -f docker-compose.yaml config --format json | node -e "$health_cmd_script")"

echo "[docker-smoke] Starting MCP server container on localhost:${PORT}"
docker run -d --name "${CONTAINER_NAME}" -p "127.0.0.1:${PORT}:8931" \
  --health-cmd "$health_cmd" --health-interval 1s --health-timeout 5s --health-retries 3 --health-start-period 10s \
  "${IMAGE_TAG}" --host 0.0.0.0 --port 8931 --browser chromium --no-sandbox --isolated --output-dir /app/output >/dev/null

ready=0
for _ in $(seq 1 80); do
  http_code="$(curl -sS -o "$response_file" -w '%{http_code}' -X POST "http://127.0.0.1:${PORT}/mcp" -H 'content-type: application/json' -d '{}' 2>/dev/null || true)"
  if [[ "${http_code}" == "400" ]] && grep -Fq 'Bad Request: the request body is not a valid JSON-RPC message' "$response_file"; then
    ready=1
    break
  fi
  sleep 0.25
done

if [[ "${ready}" != "1" ]]; then
  echo "[docker-smoke] MCP endpoint did not become ready on localhost:${PORT} (HTTP ${http_code})"
  cat "$response_file" || true
  docker logs "${CONTAINER_NAME}" || true
  exit 1
fi

echo "[docker-smoke] Waiting for Docker to report the HTTP container healthy"
health_status=''
for _ in $(seq 1 120); do
  health_status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER_NAME")"
  [[ "$health_status" == healthy || "$health_status" == unhealthy ]] && break
  sleep 0.5
done
if [[ "$health_status" != healthy ]]; then
  echo "[docker-smoke] Expected Docker health 'healthy', got '${health_status:-none}'"
  docker inspect -f '{{json .State.Health}}' "$CONTAINER_NAME" || true
  exit 1
fi

if [[ "$(docker exec "$CONTAINER_NAME" cat /proc/1/comm)" != "tini" ]]; then
  echo "[docker-smoke] Expected tini as PID 1"
  exit 1
fi

echo "[docker-smoke] Checking isolated browser session cleanup"
timeout 180s docker exec -i "$CONTAINER_NAME" node --input-type=module <<'NODE'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

for (let i = 0; i < 6; i++) {
  const client = new Client({ name: 'docker-smoke', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8931/mcp')));
    const result = await client.callTool({
      name: 'browser_navigate',
      arguments: { url: 'data:text/html,<title>Docker smoke</title>' },
    });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    const closed = await client.callTool({ name: 'browser_close', arguments: {} });
    if (closed.isError) throw new Error(JSON.stringify(closed.content));
  } finally {
    await client.close();
  }
}
NODE

zombies=1
for _ in $(seq 1 5); do
  zombies="$(docker exec "$CONTAINER_NAME" node --input-type=module -e "
    import fs from 'node:fs';
    const statuses = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))
      .flatMap(name => { try { return [fs.readFileSync('/proc/' + name + '/status', 'utf8')]; } catch { return []; } });
    console.log(statuses.filter(status => /^State:\s+Z/m.test(status)).length);
  ")"
  [[ "$zombies" == 0 ]] && break
  sleep 1
done
if [[ "$zombies" != 0 ]]; then
  echo "[docker-smoke] $zombies zombie processes remain after browser sessions closed"
  exit 1
fi

echo "[docker-smoke] Checking SIGTERM forwarding"
docker stop -t 10 "$CONTAINER_NAME" >/dev/null
if [[ "$(docker inspect -f '{{.State.ExitCode}}' "$CONTAINER_NAME")" == 137 ]]; then
  echo "[docker-smoke] Container required SIGKILL after SIGTERM"
  exit 1
fi

echo "[docker-smoke] MCP server is reachable and image is functional."
