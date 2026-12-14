import { mkdirSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import argv from "./provider-argv.json"

// Supplied by the installed package, never by a project or an RPC caller.
export const providerArgv: string[] = argv

// Match Rune's Linux AppDirs and App.PluginDataDir() for the dev release.
// A relative root would depend on the launching process's working directory.
export function pluginDataDir(): string {
  const { RUNE_DIRS_ROOT: root, XDG_DATA_HOME: data, HOME: home } = process.env
  if (root && !isAbsolute(root)) throw new Error("RUNE_DIRS_ROOT must be absolute")
  const base = root ? join(root, "data") : data && isAbsolute(data) ? data : home && join(home, ".local/share")
  if (!base || !isAbsolute(base)) throw new Error("Cannot resolve Rune data directory")
  const directory = join(base, "rune-opencode", "plugin-data", "workboard")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}
