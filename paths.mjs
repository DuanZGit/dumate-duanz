import { readFileSync, readdirSync } from "node:fs"
import { join, isAbsolute } from "node:path"
import { homedir } from "node:os"

export function desktopUserDataDir(platform = process.platform, env = process.env, home = homedir()) {
  const override = String(env.DUMATE_USER_DATA_DIR ?? "").trim()
  if (override) return override
  if (platform === "darwin") return join(home, "Library", "Application Support", "qianfan-desktop-app")
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "qianfan-desktop-app")
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "qianfan-desktop-app")
}

const DEVICE_ID_RE = /^1\|windows\.[0-9a-f]{64}$/

// The desktop app stores its device id at qianfan_desk_xdg/data/sts/device_id.json.
// Missing file, broken JSON or an unexpected shape returns "" — callers must
// not fabricate one. DUMATE_DEVICE_ID overrides for machines without the app.
export function readDeviceId({ userDataDir = desktopUserDataDir(), env = process.env } = {}) {
  const override = String(env.DUMATE_DEVICE_ID ?? "").trim()
  if (DEVICE_ID_RE.test(override)) return override
  const pick = (v) => {
    if (typeof v === "string" && DEVICE_ID_RE.test(v.trim())) return v.trim()
    if (v && typeof v === "object") {
      for (const x of Object.values(v)) {
        const hit = pick(x)
        if (hit) return hit
      }
    }
    return ""
  }
  try {
    return pick(JSON.parse(readFileSync(join(userDataDir, "qianfan_desk_xdg", "data", "sts", "device_id.json"), "utf8")))
  } catch {
    return ""
  }
}

export function discoverConfig({ userDataDir = desktopUserDataDir(), env = process.env } = {}) {
  const override = String(env.DUMATE_OPENCODE_CONFIG ?? "").trim()
  if (override) return isAbsolute(override) ? override : undefined
  const root = join(userDataDir, "qianfan_desk_xdg")
  let account
  try {
    const auth = JSON.parse(readFileSync(join(userDataDir, "auth.json"), "utf8"))
    const profile = auth.accountProfiles?.find((p) => p.profileId === auth.activeProfileId)
    account = profile?.bceAccountId
  } catch {}
  if (account) {
    if (typeof account !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(account)) return undefined
    return join(root, account, "config", "opencode", "opencode.json")
  }
  // Without an active profile, only an unambiguous single-account install is safe.
  try {
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== "global" && /^[a-zA-Z0-9_-]{1,160}$/.test(d.name))
    if (dirs.length === 1) return join(root, dirs[0].name, "config", "opencode", "opencode.json")
  } catch {}
  return undefined
}
