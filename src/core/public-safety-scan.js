import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createTextScanner } from "./text-scan.js";

const skippedDirectories = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "coverage",
  "__pycache__"
]);
const skippedExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".tgz"]);

export function scanPublicSurface(rootPath, policy = {}, options = {}) {
  const includedPaths = normalizeIncludedPaths(options.includedPaths);
  const files = listFiles(rootPath, includedPaths);
  const scanText = createTextScanner(policy);
  const findings = [];
  const skippedFiles = [];
  let filesScanned = 0;

  for (const file of files) {
    const rel = relative(options.rootDir ?? rootPath, file);
    const fileFindings = scanFileName(rel);
    findings.push(...fileFindings);

    const stats = statSync(file);
    if (stats.size > (policy.maxScannedFileBytes ?? 512_000)) {
      skippedFiles.push({ path: rel, bytes: stats.size });
      findings.push({
        id: "surface.file_not_scanned",
        severity: "high",
        title: "File exceeded scan size limit",
        location: rel,
        evidence: `${stats.size} bytes`,
        recommendation: "Scan the file separately, lower the file size, or raise maxScannedFileBytes deliberately in policy."
      });
      continue;
    }

    const content = readFileSync(file, "utf8");
    filesScanned += 1;
    for (const match of scanText(content, rel)) findings.push(match);
  }

  return {
    status: findings.length === 0 ? "pass" : "fail",
    rootPath: options.displayRoot ?? rootPath,
    filesScanned,
    skippedFiles,
    findings
  };
}

function normalizeIncludedPaths(paths) {
  if (paths === undefined) return null;
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) {
    throw new TypeError("includedPaths must be an array of repository-relative paths.");
  }
  return new Set(paths.map((path) => path.split("\\").join("/")));
}

function listFiles(rootPath, includedPaths) {
  const files = [];
  const directories = new Set();
  for (const path of includedPaths ?? []) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      directories.add(path.slice(0, i));
    }
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const rel = includedPaths && relative(rootPath, fullPath).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!skippedDirectories.has(entry.name) && (!includedPaths || directories.has(rel))) {
          walk(fullPath);
        }
      } else if (entry.isFile() && !skippedExtensions.has(extensionOf(entry.name)) &&
          (!includedPaths || includedPaths.has(rel))) {
        files.push(fullPath);
      }
    }
  }
  walk(rootPath);
  return files.sort();
}

function scanFileName(path) {
  const normalized = path.toLowerCase();
  const findings = [];
  const rootEnvFile = normalized.startsWith(".env.") && normalized !== ".env.example";
  if (normalized.endsWith(".env") || normalized.includes("/.env.") || rootEnvFile) {
    findings.push({
      id: "surface.env_file",
      severity: "critical",
      title: "Environment file included in public surface",
      location: path,
      recommendation: "Commit .env.example only; keep real environment files outside the repository."
    });
  }
  if (normalized.includes("id_rsa") || normalized.includes("private-key")) {
    findings.push({
      id: "surface.private_key_path",
      severity: "critical",
      title: "Private-key-like file path detected",
      location: path,
      recommendation: "Remove private key material from the repository."
    });
  }
  return findings;
}

function extensionOf(fileName) {
  const index = fileName.lastIndexOf(".");
  return index === -1 ? "" : fileName.slice(index).toLowerCase();
}
