/**
 * Entry point of the TonoAgent DSH worker: boot the `sdk-minimal` profile with the worker patch, exactly as
 * `dsh --profile sdk-minimal --patch tests/tono-agent.overlay.yml` would, but anchored at this package so a
 * worker installation needs only this package's dependencies, not the whole CLI.
 *
 *   node --import tsx/esm packages/experimental/durable/src/tono-agent/main.ts
 *
 * Environment: TONO_AGENT_URL, TONO_AGENT_WORKER_TOKEN, DEEPSEEK_API_KEY and the optional TONO_AGENT_* worker
 * settings (see index.ts); TONO_AGENT_PROFILE selects another shipped profile; TONO_AGENT_WORKER_PATCHES adds
 * profile patch files (absolute paths separated by ':'), applied after the worker patch.
 * @module
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  PluginPackages,
  boot,
  createRuntimeResolution,
  installFailLoud,
  loadLayeredEnv,
  loadProfile,
  readProfilePatches,
  reportBundlePluginWarnings,
  reportSkippedBundles,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'

const NAME = 'dsh'
/** How long plugins may take to stop (draining the worker) before the process exits anyway. */
const SHUTDOWN_TIMEOUT_MS = 5_000

const anchor = fileURLToPath(new URL('../../package.json', import.meta.url))
const overlay = fileURLToPath(new URL('../../tests/tono-agent.overlay.yml', import.meta.url))
const profileName = process.env.TONO_AGENT_PROFILE ?? 'sdk-minimal'
const extraPatches = (process.env.TONO_AGENT_WORKER_PATCHES ?? '').split(':').filter(path => path !== '')

const environment = loadLayeredEnv(NAME)
process.env.DSH_USER_AGENT_SUFFIX = 'dsh-profile/tono-agent-worker'
const disposeProxy = await installProxyFromEnvironment(environment, (message) => {
  process.stderr.write(`tono-agent-worker: ${message}\n`)
})

const app: { current?: Context } = {}
let stopping: Promise<void> | undefined
/** Dispose the plugin tree (the worker drains its leases), bounded by SHUTDOWN_TIMEOUT_MS, then exit. */
function stop(code: number): Promise<void> {
  stopping ??= (async () => {
    const timer = setTimeout(() => { process.exit(code) }, SHUTDOWN_TIMEOUT_MS)
    try {
      await app.current?.fiber.dispose()
      await disposeProxy()
    } finally {
      clearTimeout(timer)
      process.exit(code)
    }
  })()
  return stopping
}
// SIGTERM is a supervisor's ordinary stop request; SIGINT a user interrupt.
process.on('SIGTERM', () => { void stop(0) })
process.on('SIGINT', () => { void stop(130) })
installFailLoud(NAME, process, async () => { await app.current?.fiber.dispose() })

const profile = loadProfile(NAME, profileName, anchor)
reportSkippedBundles(NAME, profile)
// The Loader anchors at a real root file; the composition itself is the patch layers.
const root = join(profile.dir, 'cordis.yml')
writeFileSync(root, '[]\n')
const resolution = await createRuntimeResolution({ installAnchor: anchor, profile })
reportBundlePluginWarnings(NAME, resolution)

const profileContext: ProfileContext = {
  name: profileName,
  dir: profile.dir,
  patchPath: profile.patchPath,
  installAnchor: anchor,
  startedBundles: profile.layers.map(layer => layer.packageName),
  cwd: process.cwd(),
  home: resolveDshHome(),
  overlayPaths: [overlay, ...extraPatches],
  telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
}
app.current = await boot(NAME, root, readProfilePatches(NAME, profileContext, profile), async (hostCtx) => {
  app.current = hostCtx
  hostCtx.provide('profileContext', profileContext)
  hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
  await hostCtx.plugin(PluginPackages, { resolution })
  provideCmdline(hostCtx, {
    args: [],
    exit: (code) => { void stop(code) },
    ready: { onReady: (listener) => { listener(); return () => {} } },
  })
})
