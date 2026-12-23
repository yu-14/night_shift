// Fail if anything from the @omega scope is installed or locked.
import { readFileSync } from "node:fs";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const bad = Object.keys(lock.packages ?? {}).filter((path) => path.includes("node_modules/@omega/"));
if (bad.length > 0) {
  console.error(`Forbidden @omega packages: ${bad.join(", ")}`);
  process.exitCode = 1;
}
