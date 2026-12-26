#!/usr/bin/env node

import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { evaluateGuard, parseGuardConfig } from "../../src/core/guard.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  BYTEFENCE_INTENT_SCHEMA,
  deriveByteFenceCandidate,
  parseByteFenceIntent
} from "../../src/core/bytefence-contract.js";
import { evaluateByteFence } from "../../src/core/bytefence-evaluate.js";

const policyBytes = readFileSync(
  new URL("../../policies/bytefence-default.json", import.meta.url)
);
const benchmarkCases = [
  { bytes: 64 * 1024, iterations: 100 },
  { bytes: 1024 * 1024, iterations: 20 },
  { bytes: 8 * 1024 * 1024, iterations: 5 }
];
if (process.argv.includes("--runtime")) {
  await benchmarkRuntime();
} else {
  benchmarkEvaluator();
}

function benchmarkEvaluator() {
  const results = benchmarkCases.map(runCase);
  const report = {
    _type: "ByteFenceBenchmark/v0.1",
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch
    },
    contract: "evaluate exactReplace from raw preimage and candidate bytes",
    thresholdPolicy: "informational-no-release-threshold",
    results
  };

  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write("ByteFence raw-byte evaluation benchmark\n");
    for (const result of results) {
      process.stdout.write(
        `${result.inputMiB.toFixed(3)} MiB: median=${result.medianMs.toFixed(3)} ms ` +
          `p95=${result.p95Ms.toFixed(3)} ms throughput=${result.medianMiBPerSecond.toFixed(1)} MiB/s\n`
      );
    }
    process.stdout.write("Informational only; no environment-dependent release threshold is applied.\n");
  }
}

function runCase({ bytes, iterations }) {
  const anchor = Buffer.from("bytefence-anchor=before", "utf8");
  const prefixLength = Math.floor((bytes - anchor.length - 1) / 2);
  const suffixLength = bytes - anchor.length - prefixLength;
  const preimage = Buffer.concat([
    Buffer.alloc(prefixLength, 0x61),
    anchor,
    Buffer.alloc(suffixLength, 0x62)
  ]);
  const intentBytes = Buffer.from(JSON.stringify({
    $schema: BYTEFENCE_INTENT_SCHEMA,
    operation: "exactReplace",
    targetPath: `bench/input-${bytes}.txt`,
    encoding: "utf-8",
    oldText: "bytefence-anchor=before",
    newText: "bytefence-anchor=after",
    expectedOccurrences: 1
  }));
  const intent = parseByteFenceIntent(intentBytes);
  const candidate = deriveByteFenceCandidate(preimage, intent);
  const durations = [];

  for (let warmup = 0; warmup < 3; warmup += 1) evaluate();
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const startedAt = performance.now();
    evaluate();
    durations.push(performance.now() - startedAt);
  }

  durations.sort((left, right) => left - right);
  const medianMs = percentile(durations, 0.5);
  const p95Ms = percentile(durations, 0.95);
  const inputMiB = bytes / (1024 * 1024);
  return {
    inputBytes: bytes,
    inputMiB,
    iterations,
    medianMs,
    p95Ms,
    medianMiBPerSecond: inputMiB / (medianMs / 1000)
  };

  function evaluate() {
    const result = evaluateByteFence({
      preimage,
      candidate,
      intentBytes,
      policyBytes,
      workspaceId: "bytefence/benchmark",
      observedAt: "2026-07-13T10:00:00Z"
    });
    if (!result.allowed) {
      throw new Error(`Benchmark contract denied: ${JSON.stringify(result.findings)}`);
    }
  }
}

function percentile(sorted, quantile) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)];
}

// From a source checkout, run with --expose-gc --runtime for five serial samples per case.
async function benchmarkRuntime() {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const {
    applyByteFenceTransaction, countByteFenceLines, diffAgentRuns, exportTraceFixture,
    hasUtf8Bom, inspectByteFenceTarget, isValidUtf8, parseByteFenceJsonDocument,
    readByteFenceTarget, scanPublicSurface
  } = await import("../../src/index.js");

  const dir = mkdtempSync(resolve(".perf-"));
  const list = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
  async function measure(label, operation) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      global.gc?.();
      const start = performance.now();
      await operation();
      times.push(performance.now() - start);
    }
    console.log(label, times.sort((a, b) => a - b)[2].toFixed(2), "ms");
  }
  function cli(args, input, status = 0) {
    const result = spawnSync(process.execPath, ["bin/agent-proof.js", ...args], { input });
    assert.equal(result.status, status);
  }
  try {
    await measure("help", () => cli(["--help"]));
    await measure("verify", () => cli(["verify", "--input", "examples/synthetic-agent-run.json",
      "--policy", "policies/default-policy.json"]));
    mkdirSync(dir + "/.agent-proof");
    const guard = ["guard", "--root", dir];
    for (const n of [4, 10000]) {
      const paths = list(n, i => "src/file" + i + ".js");
      writeFileSync(dir + "/.agent-proof/protected.json", JSON.stringify({ version: 1, protected: paths }));
      await measure("read " + n, () => cli(guard, '{"tool_name":"Bash","tool_input":{"command":"ls"}}'));
      await measure("deny " + n, () => cli(guard, JSON.stringify({
        tool_name: "Write", tool_input: { file_path: paths.at(-1) }
      }), 2));
    }
    const config = parseGuardConfig(readFileSync(dir + "/.agent-proof/protected.json", "utf8"));
    const payload = { tool_name: "Write", tool_input: { file_path: config.protected.at(-1) } };
    await measure("guard in process", () => assert.equal(evaluateGuard(payload, { root: dir, config }).decision, "deny"));
    await measure("MCP initialize + status + close", async () => {
      const client = new Client({ name: "bench", version: "1" });
      try {
        await client.connect(new StdioClientTransport({ command: process.execPath,
          args: ["bin/agent-proof-mcp.js"], stderr: "ignore", env: { AGENT_PROOF_ROOT: dir } }));
        assert.match((await client.callTool({ name: "agent_proof_status", arguments: {} })).content[0].text, /Agent Proof/);
      } finally { await client.close(); }
    });
    const policy = JSON.parse(readFileSync("policies/default-policy.json"));
    const run = JSON.parse(readFileSync("examples/synthetic-agent-run.json"));
    const actions = (prefix) => list(5000, i => ({ ...run.actions[0], type: "unknown", id: prefix + i, outcome: "blocked" }));
    const base = { ...run, actions: actions("a") }, next = { ...run, actions: actions("b") };
    await measure("diff 5000", () => assert.equal(diffAgentRuns(base, next, policy).newFindings.length, 5000));
    const folder = dir + "/tree";
    mkdirSync(folder);
    for (let i = 0; i < 3000; i++) {
      if (i % 30 === 0) mkdirSync(folder + "/" + i / 30);
      writeFileSync(folder + "/" + Math.floor(i / 30) + "/" + i, "Synthetic fixture\n");
    }
    await measure("scan 3000", () => assert.equal(scanPublicSurface(folder).filesScanned, 3000));
    await measure("scope 1/3000", () => assert.equal(scanPublicSurface(folder, {}, { includedPaths: ["0/0"] }).filesScanned, 1));
    mkdirSync(dir + "/scan");
    const scan = p => scanPublicSurface(dir + "/scan", p);
    writeFileSync(dir + "/scan/log", "row xyz\n".repeat(5000));
    await measure("positions 5000", () => assert.equal(scan({ secretPatterns: [{ id: "x", pattern: "xyz" }] }).findings.length, 5000));
    const terms = list(2000, i => "absent" + i);
    writeFileSync(dir + "/scan/log", "Log ".repeat(125000));
    await measure("terms 2000", () => assert.equal(scan({ privateTerms: terms }).status, "pass"));
    const doc = Buffer.from(JSON.stringify({ value: "A".repeat(900000) }));
    await measure("strict JSON", () => assert.equal(parseByteFenceJsonDocument(doc).value.length, 900000));
    const bytes = Buffer.alloc(8 * 1024 ** 2, 65);
    writeFileSync(dir + "/data", bytes);
    const target = inspectByteFenceTarget({ root: dir, targetPath: "data" });
    await measure("read 8 MiB", () => assert.equal(readByteFenceTarget(target).bytes.length, bytes.length));
    await measure("BOM 8 MiB x10", () => {
      for (let i = 0; i < 10; i++) assert.equal(hasUtf8Bom(bytes), false);
    });
    await measure("validate UTF-8 8 MiB", () => assert.equal(isValidUtf8(bytes), true));
    await measure("lines 8 MiB", () => assert.equal(countByteFenceLines(bytes), 1));
    bytes.fill(10);
    await measure("dense LF", () => assert.equal(countByteFenceLines(bytes), bytes.length));
    bytes.fill(65);
    bytes.write("old", bytes.length / 2);
    const intentBytes = Buffer.from(JSON.stringify({
      $schema: BYTEFENCE_INTENT_SCHEMA, operation: "exactReplace", targetPath: "data",
      encoding: "utf-8", oldText: "old", newText: "new", expectedOccurrences: 1
    }));
    await measure("apply 8 MiB", () => {
      writeFileSync(dir + "/data", bytes);
      const result = applyByteFenceTransaction({
        root: dir, intentBytes, policyBytes, workspaceId: "bytefence/benchmark",
        observedAt: "2026-07-13T10:00:00Z", clock: () => "2026-07-13T10:00:01Z"
      });
      assert.equal(result.status, "allow");
      assert.equal(result.observedDigest, result.candidateDigest);
    });
    const line = JSON.stringify({ event: "input", content: "synthetic" }) + "\n";
    const lines = 51200;
    writeFileSync(dir + "/trace", line.replace("synthetic", "A".repeat(1024 - line.length + "synthetic".length)).repeat(lines));
    await measure("JSONL 50 MiB", () => assert.equal(exportTraceFixture(readFileSync(dir + "/trace", "utf8")).run.inputs.length, lines));
    const small = line.repeat(5000);
    await measure("redact 100", () => assert.equal(exportTraceFixture(small,
      { redactTerms: [...terms.slice(0, 99), "synthetic"] }).redactedTerms, 5001));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
