// Writes latest.json, the file installed apps read to find an update.
// Usage: node scripts/latest-json.mjs <assets-dir> <version> <owner/repo>

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const PLATFORMS = {
  "windows-x86_64": /-setup\.exe$/,
  "linux-x86_64-deb": /\.deb$/,
  "darwin-aarch64": /_aarch64-apple-darwin\.app\.tar\.gz$/,
  "darwin-x86_64": /_x86_64-apple-darwin\.app\.tar\.gz$/,
};

const [dir, version, repo] = process.argv.slice(2);
if (!dir || !version || !repo) {
  console.error("usage: latest-json.mjs <assets-dir> <version> <owner/repo>");
  process.exit(1);
}

const files = readdirSync(dir);
const platforms = {};
for (const [platform, pattern] of Object.entries(PLATFORMS)) {
  const file = files.find((f) => pattern.test(f) && files.includes(`${f}.sig`));
  if (!file) continue;
  platforms[platform] = {
    signature: readFileSync(path.join(dir, `${file}.sig`), "utf8").trim(),
    url: `https://github.com/${repo}/releases/download/v${version}/${encodeURIComponent(file)}`,
  };
}

if (Object.keys(platforms).length === 0) {
  console.log("No signed artifacts; not writing latest.json.");
} else {
  const latest = { version, pub_date: new Date().toISOString(), platforms };
  writeFileSync(path.join(dir, "latest.json"), JSON.stringify(latest, null, 2));
  console.log(`latest.json covers ${Object.keys(platforms).join(", ")}`);
}
