import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { commandSucceeds } from "../src/preflight.js";

// node itself is the test command, so the tests need no Claude or Codex and run on every system.
const node = process.execPath;

test("returns true when the command exits with 0", () => {
  assert.equal(commandSucceeds(node, ["-e", "process.exit(0)"]), true);
});

test("returns false when the command exits with a non-zero code", () => {
  assert.equal(commandSucceeds(node, ["-e", "process.exit(3)"]), false);
});

test("returns false, and does not throw, when the executable does not exist", () => {
  assert.equal(commandSucceeds("codehands-no-such-cli", ["--version"]), false);
});

test("returns false, and stops waiting, when the command runs past the timeout", () => {
  const started = Date.now();
  const result = commandSucceeds(node, ["-e", "setTimeout(() => {}, 30000)"], 300);

  assert.equal(result, false);
  assert.ok(Date.now() - started < 5000, "it waited for the command to finish instead of timing out");
});

// The bug this helper fixes: npm installs a CLI on Windows as a .cmd file, which spawnSync can't find by name.
test(
  "finds a .cmd install by its bare name and passes the arguments on (Windows)",
  { skip: process.platform !== "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "codehands-preflight-"));
    const savedPath = process.env.PATH;
    try {
      // Exits 0 for --version and 5 for anything else, like a real CLI would for a bad command.
      writeFileSync(
        join(dir, "codehands-fake-cli.cmd"),
        '@ECHO off\r\nIF "%~1"=="--version" (EXIT /B 0)\r\nEXIT /B 5\r\n'
      );
      process.env.PATH = dir + delimiter + savedPath;

      assert.equal(commandSucceeds("codehands-fake-cli", ["--version"]), true);
      assert.equal(commandSucceeds("codehands-fake-cli", ["other"]), false);
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
