// Shared helpers for staging the target copy into a VM across all languages.
import { rt } from "../i18n/index.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Machine } from "./machines.ts";

export const WORKSPACE_MEMORY_MIB = 1024;

/** Memory budget available to all disposable VMs after leaving half for the host OS/apps and subtracting the workspace VM. */
export const spareMemory = (totalBytes: number) => Math.floor(totalBytes / 2 / 1024 / 1024) - WORKSPACE_MEMORY_MIB;
const MAKE_DIRS = "mkdir -p /work /repro /deps /home/pf && chown 1000:1000 /work /repro /deps /home/pf";

export async function makeTar(dir: string, signal: AbortSignal): Promise<string> {
  const tar = `${dir}.tar`;
  // COPYFILE_DISABLE prevents macOS from embedding `._*` AppleDouble metadata files in the archive.
  await promisify(execFile)("tar", ["-cf", tar, "-C", dir, "."], { signal, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return tar;
}

export async function unpack(machine: Machine, tar: string, signal: AbortSignal) {
  await must(machine, "sh", ["-c", MAKE_DIRS], { signal, root: true, cwd: "/" });
  await machine.box.fs().copyFromHost(tar, "/tmp/plastic.tar");
  await must(machine, "tar", ["-xf", "/tmp/plastic.tar", "-C", "/work", "--no-same-owner"], { signal, timeoutMs: 600_000 });
  await must(machine, "rm", ["-f", "/tmp/plastic.tar"], { signal, root: true });
}

export async function must(machine: Machine, command: string, args: string[], options: Parameters<Machine["run"]>[2]): Promise<string> {
  const r = await machine.run(command, args, options);
  if (r.code !== 0) throw new Error(rt("Failed to set up the VM ({0}): {1}", command, r.timedOut ? rt("timed out") : r.stderr.trim().slice(0, 300)));
  return r.stdout;
}
