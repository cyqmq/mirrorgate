/*
 * EdgeOne (Tencent Cloud) edge-function entry adapter.
 *
 * EdgeOne Edge Functions use the service-worker style:
 *   addEventListener("fetch", (event) => event.respondWith(handle(request, env)))
 * while edge/src/worker.js is an ESM Worker (export default { fetch }). This
 * adapter re-exports the same handleRequest behind an EdgeOne-compatible entry.
 *
 * Deployment (see docs/self-hosting.md §5):
 *   1. Bundle the worker so the runtime does not have to resolve the ESM
 *      imports itself (EdgeOne support for import varies by runtime version):
 *        npx esbuild edge/src/worker.js --bundle --format=esm \
 *          --outfile=dist/edgeone/worker-bundle.js
 *   2. Put this file (or its bundled equivalent) and the bundle into the
 *      EdgeOne edge-function directory (e.g. edge-functions/), and set the
 *      HOME_URL environment variable (e.g. https://github.com/cyqmq/mirrorgate).
 *   3. Bind the go.<domain> route to this edge function.
 *
 * NOTE: The adapter is written against EdgeOne's documented
 * addEventListener("fetch", …) contract but has not been exercised here;
 * verify against your EdgeOne runtime version.
 */
import { handleRequest } from "./src/worker.js";

addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request, {}));
});
