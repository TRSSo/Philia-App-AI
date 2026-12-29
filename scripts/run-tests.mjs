import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const testDir = path.resolve(__dirname, "..", "test")
const files = fs
  .readdirSync(testDir)
  .filter(f => f.endsWith(".test.js"))
  .sort()
  .map(f => path.join(testDir, f))

const res = spawnSync(process.execPath, ["--test", "--test-timeout=20000", ...files], {
  stdio: "inherit",
})
process.exit(res.status ?? 1)
