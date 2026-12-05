import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readSessionFile } from "./usage-log.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The entries of every Pi session file in `directories`, with each entry once. A forked session
 * starts with copies of the source's entries, which keep their IDs and timestamps, so reading each
 * file on its own would count the source's requests again. Model changes stay in every file
 * because usage is attributed to the model selected when a request ran.
 */
export async function sessionDirectoryEntries(directories: readonly string[]): Promise<unknown[]> {
  const seen = new Set<string>();
  const entries: unknown[] = [];
  for (const directory of directories) {
    if (!existsSync(directory)) continue;
    const files = (await readdir(directory)).filter((file) => file.endsWith(".jsonl")).sort();
    for (const file of files) {
      for (const entry of await readSessionFile(join(directory, file))) {
        if (
          isRecord(entry) &&
          typeof entry["id"] === "string" &&
          entry["type"] !== "model_change"
        ) {
          const key = `${entry["id"]}:${String(entry["timestamp"])}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        entries.push(entry);
      }
    }
  }
  return entries;
}
