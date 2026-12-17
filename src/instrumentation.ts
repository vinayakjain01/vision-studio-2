/**
 * Next.js's documented server-startup hook — `register()` runs once, before
 * the server starts handling requests, in whichever runtime is configured
 * (this app only cares about `nodejs`; the edge runtime has no event loop of
 * its own to monitor the same way).
 *
 * MUST live under `src/` (next to `src/middleware.ts`), not at the project
 * root — this app uses a `src/` directory, and Next.js only looks for the
 * instrumentation file inside it in that layout. Production incident
 * (2026-12-02): this file sat at the project root for who knows how long;
 * `next build` silently never emitted it into `.next/server/` at all (only
 * into the webpack module cache), so `register()` never ran on any restart
 * and the boot-resume logic below — despite looking correct and passing its
 * own tests — had never actually fired in production. A live "Generate"
 * batch's already-queued jobs sat cold after every deploy restart, every
 * time, silently "fixed" in practice only by some unrelated request
 * happening to hit `ensurePoolRunning()` shortly afterward.
 *
 * The real work lives in `instrumentation.node.ts`, a SEPARATE file — Next's
 * own docs on "Specifying the runtime" show exactly this split (a dedicated
 * module per runtime, dispatched from here) as the supported way to keep
 * Node-only code out of the Edge bundle. A single shared function with an
 * early `if (… !== 'nodejs') return` guard, which is what this file used to
 * be, looks equivalent at the source level but is not: `instrumentation.ts`
 * is compiled for BOTH runtimes (it has to be — Next can't know ahead of
 * time which one a given deployment needs it for), and dev mode's webpack
 * does not dead-code-eliminate the early return before resolving the
 * dynamic imports written inline after it, only production's does. The
 * Edge-targeted dev compile tried to resolve the Node-only chain anyway —
 * `@/jobs/shutdown` → `@/db/client` → `better-sqlite3` → `fs`, which does
 * not exist in that runtime — and `next dev` failed outright on every route
 * behind middleware (2026-12-17). Moving the Node-only chain into a second
 * file that THIS file only ever reaches via `import()`, never inline, means
 * the Edge compile has nothing of that chain to resolve in the first place.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNode } = await import('./instrumentation.node')
    await registerNode()
  }
}
