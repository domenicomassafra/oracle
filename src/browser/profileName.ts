// Nativo cercato: Chrome profile name lives in Local State (profile.info_cache) and Default/Preferences (profile.name); no CLI/flag sets it.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const ORACLE_PROFILE_NAME = "Oracle (agenti)";
const CHROME_DEFAULT_NAMES = new Set(["", "your chrome", "il tuo chrome", "person 1", "persona 1"]);

async function patchJson(file: string, patch: (data: Record<string, any>) => boolean) {
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  if (!patch(data)) return;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

/** Give Oracle's own Chrome profile a recognizable name unless someone already chose one. */
export async function ensureOracleProfileName(
  userDataDir: string,
  profileDirectory = "Default",
  name = ORACLE_PROFILE_NAME,
): Promise<void> {
  const isDefault = (value: unknown) =>
    typeof value !== "string" || CHROME_DEFAULT_NAMES.has(value.trim().toLowerCase());
  await patchJson(path.join(userDataDir, "Local State"), (state) => {
    const entry = (((state.profile ??= {}).info_cache ??= {})[profileDirectory] ??= {});
    if (!isDefault(entry.name) && entry.name !== name) return false;
    entry.name = name;
    entry.is_using_default_name = false;
    return true;
  });
  await patchJson(path.join(userDataDir, profileDirectory, "Preferences"), (prefs) => {
    const profile = (prefs.profile ??= {});
    if (!isDefault(profile.name) && profile.name !== name) return false;
    profile.name = name;
    profile.using_default_name = false;
    return true;
  });
}
