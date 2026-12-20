import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist-purefront");
const zipPath = path.join(root, "dist-purefront-itch.zip");

execSync("npm run build:purefront", { cwd: root, stdio: "inherit" });

if (!fs.existsSync(distDir)) {
  throw new Error(`Missing build directory: ${distDir}`);
}

const pyCode = [
  "import os, sys, zipfile",
  "root, out = sys.argv[1], sys.argv[2]",
  "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:",
  "  for dp, _, files in os.walk(root):",
  "    for f in sorted(files):",
  "      full = os.path.join(dp, f)",
  "      rel = os.path.relpath(full, root).replace(os.sep, '/')",
  "      z.write(full, rel)",
  "with zipfile.ZipFile(out, 'r') as z:",
  "  names = z.namelist()",
  "  assert 'index.html' in names, 'index.html missing from zip root'",
  "  assert all('\\\\' not in n for n in names), 'backslash found in zip entry'",
  "  assert len(names) < 1000, f'itch.io 1000-file limit exceeded: {len(names)}'",
  "  print(f'Packaged {out}: {len(names)} files, {os.path.getsize(out)/1048576:.2f} MB')",
].join("\n");

execSync(
  `python -c "${pyCode.replace(/"/g, '\\"')}" "${distDir}" "${zipPath}"`,
  {
    cwd: root,
    stdio: "inherit",
  },
);
