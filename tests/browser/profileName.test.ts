import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureOracleProfileName } from "../../src/browser/profileName.js";

async function setup(name: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
  await writeFile(
    path.join(dir, "Local State"),
    JSON.stringify({ profile: { info_cache: { Default: { name } } } }),
  );
  await mkdir(path.join(dir, "Default"));
  await writeFile(path.join(dir, "Default", "Preferences"), JSON.stringify({ profile: { name } }));
  return dir;
}
const read = async (dir: string, file: string) =>
  JSON.parse(await readFile(path.join(dir, file), "utf8"));

describe("ensureOracleProfileName", () => {
  it("names a default-named profile", async () => {
    const dir = await setup("Il tuo Chrome");
    await ensureOracleProfileName(dir);
    expect((await read(dir, "Local State")).profile.info_cache.Default.name).toBe(
      "Oracle (agenti)",
    );
    expect((await read(dir, "Default/Preferences")).profile.name).toBe("Oracle (agenti)");
  });
  it("keeps a name somebody chose", async () => {
    const dir = await setup("Lavoro");
    await ensureOracleProfileName(dir);
    expect((await read(dir, "Local State")).profile.info_cache.Default.name).toBe("Lavoro");
    expect((await read(dir, "Default/Preferences")).profile.name).toBe("Lavoro");
  });
  it("names a profile that does not exist yet", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    await ensureOracleProfileName(dir);
    expect((await read(dir, "Local State")).profile.info_cache.Default.name).toBe(
      "Oracle (agenti)",
    );
  });
});
