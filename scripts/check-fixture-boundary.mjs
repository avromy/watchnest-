// Release builds may never import the interactive fixture runner or its API mocks.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
async function check(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) await check(file);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      const source = await readFile(file, "utf8");
      if (
        /["'][^"'\n]*(?:e2e\/fixtures|scripts\/dev-fixtures|@playwright\/test)[^"'\n]*["']/.test(
          source,
        )
      ) {
        throw Error(
          "Development fixture dependency in application source: " + file,
        );
      }
    }
  }
}
await check(join(root, "src"));
