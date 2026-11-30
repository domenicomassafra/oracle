import { test, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const exec = promisify(execFile);

test("--generate-video refuses API runs and a --write-output on the same file", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-video-cli-"));
  const env = { ...process.env, ORACLE_HOME_DIR: home, ORACLE_NO_DETACH: "1", ORACLE_ENGINE: "" };
  const clip = path.join(home, "clip.mp4");
  const base = ["--import", "tsx", "bin/oracle-cli.ts", "--prompt", "x", "--generate-video", clip];
  try {
    await expect(
      exec(process.execPath, [...base, "--engine", "api", "--model", "gpt-5.1"], { env }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("needs --engine browser") });
    await expect(
      exec(
        process.execPath,
        [
          ...base,
          "--engine",
          "browser",
          "--model",
          "gemini-3.1-pro",
          "--write-output",
          path.join(home, ".", "clip.mp4"),
        ],
        { env },
      ),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("must not point at") });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}, 60_000);
