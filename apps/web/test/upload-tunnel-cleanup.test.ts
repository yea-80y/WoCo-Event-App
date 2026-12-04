/**
 * The upload scripts open an SSH tunnel to localhost:3000 and close it in `finally`.
 * A `process.exit()` in the `catch` ends the process before `finally` runs, so every
 * failed upload left its tunnel holding the port: on 2026-12-04 a timed-out upload's
 * tunnel outlived it, and the next deploy waited 15 s for a tunnel it could not open.
 * The failure path sets `process.exitCode` and lets `finally` close the tunnel.
 *
 * MUTATION: put `process.exit(1)` back in either catch and its case goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const name of ["upload-to-swarm-feed.cjs", "upload-scanner-to-swarm.cjs"]) {
  test(`${name}: a failed upload still closes its tunnel`, () => {
    const src = readFileSync(new URL(`../../../scripts/${name}`, import.meta.url), "utf8");
    const catchAt = src.lastIndexOf("} catch (err) {");
    const finallyAt = src.indexOf("} finally {", catchAt);
    assert.ok(catchAt > 0 && finallyAt > catchAt, "the outer try ends in catch + finally");
    const catchBody = src.slice(catchAt, finallyAt);
    assert.doesNotMatch(catchBody, /process\.exit\(/, "process.exit skips finally");
    assert.match(catchBody, /process\.exitCode = 1;/);
    assert.match(src.slice(finallyAt, finallyAt + 200), /if \(sshTunnel\) \{\s*sshTunnel\.kill\(\);/);
  });
}
