// Some platforms are reached in their desktop app through a small plugin of
// Pivoom's own. Connecting the platform puts it there, so nobody has to know it
// exists. It does nothing until the desktop link is turned on, and no program is
// ever restarted from here: one that reads plugins only at start loads it next time.
import type { PlatformEntry } from '../shared/core.mts'

/** ready: this version was there already. absent: the program that would carry it is not on this computer. */
export type PluginOutcome = 'ready' | 'installed' | 'absent' | 'failed'
export type PluginInstaller = () => Promise<PluginOutcome>

/** Two askers at the same moment (connecting, and the link's switch) share one installation. */
export function oneAtATime(install: PluginInstaller): PluginInstaller {
  let running: Promise<PluginOutcome> | null = null
  return () => running ??= Promise.resolve().then(install).catch((): PluginOutcome => 'failed').finally(() => { running = null })
}

export class DesktopPlugins {
  #installers: Map<string, PluginInstaller>
  #changed: () => void
  #states = new Map<string, NonNullable<PlatformEntry['plugin']>>()
  #closed = false
  constructor(installers: Map<string, PluginInstaller>, changed: () => void) { this.#installers = installers; this.#changed = changed }

  state(platform: string) { return this.#states.get(platform) }

  /** Never throws and never holds up the member: without the plugin only the desktop link is missing. */
  async ensure(platform: string): Promise<void> {
    const install = this.#installers.get(platform)
    if (!install || this.#closed) return
    // Once put in place during this run it still waits for the program's next start; looking again must not hide that.
    const before = this.#states.get(platform)
    this.#set(platform, 'installing')
    const outcome = await install().catch((): PluginOutcome => 'failed')
    this.#set(platform, outcome === 'absent' ? undefined : outcome === 'ready' && before === 'installed' ? before : outcome)
  }

  #set(platform: string, state: PlatformEntry['plugin']) {
    if (state) this.#states.set(platform, state)
    else this.#states.delete(platform)
    if (!this.#closed) this.#changed()
  }

  close() { this.#closed = true }
}
