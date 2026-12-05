"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { runUri, problem, foundIndexes, main, subjectPattern, backlog } = require("./rekor-check.js");

const REPO = "tizenshelf/tizenshelf-catalog";
const RUN = `https://github.com/${REPO}/actions/runs/42/attempts/1`;

/** A DER fragment as Fulcio writes the run extension: OID, OCTET STRING, UTF8String. */
function extension(uri, critical = false) {
  const text = Buffer.from(uri, "utf8");
  const inner = Buffer.concat([Buffer.from([0x0c, text.length]), text]);
  return Buffer.concat([
    Buffer.from("3082", "hex"),
    Buffer.from("060a2b0601040183bf300115", "hex"),
    critical ? Buffer.from("0101ff", "hex") : Buffer.alloc(0),
    Buffer.from([0x04, inner.length]),
    inner
  ]);
}

function entry(der) {
  const pem = "-----BEGIN CERTIFICATE-----\n" + der.toString("base64") + "\n-----END CERTIFICATE-----\n";
  const body = { spec: { signature: { publicKey: { content: Buffer.from(pem).toString("base64") } } } };
  return { uuid: { body: Buffer.from(JSON.stringify(body)).toString("base64") } };
}

const io = (uri, run) => ({ repo: REPO, rekor: async () => entry(extension(uri)), run: async () => run });
const good = { path: ".github/workflows/publish.yml", head_branch: "main" };

test("the run URI is read from the certificate's Fulcio extension", () => {
  assert.equal(runUri(extension(RUN)), RUN);
  assert.equal(runUri(extension(RUN, true)), RUN);
  assert.equal(runUri(Buffer.from("no extension")), null);
});

test("a signature checks out only for this repository's signing workflows on main", async () => {
  assert.equal(await problem(1, io(RUN, good)), null);
  assert.equal(await problem(1, io(RUN, { ...good, path: ".github/workflows/timestamp.yml" })), null);
  assert.match(await problem(1, io(RUN, null)), /does not have/);
  assert.match(await problem(1, io(RUN, { ...good, path: ".github/workflows/scan.yml" })), /scan\.yml/);
  assert.match(await problem(1, io(RUN, { ...good, head_branch: "evil" })), /made on evil/);
  assert.match(await problem(1, io("https://github.com/someone/else/actions/runs/1", good)), /someone\/else/);
  assert.match(await problem(1, io("https://example.com/x", good)), /names no workflow run/);
});

test("main reads the monitor's json lines and reports what does not check out", async () => {
  assert.deepEqual(foundIndexes('{"Index":5}\n\n{"Index":9}\n'), [5, 9]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rekor-check-"));
  try {
    const found = path.join(dir, "found.json");
    fs.writeFileSync(found, '{"Index":5}\n{"Index":9}\n');
    const logs = [];
    const fake = {
      ...io(RUN, good),
      run: async () => good,
      rekor: async (index) => {
        if (index === 9) throw new Error("offline");
        return entry(extension(RUN));
      },
      log: (line) => logs.push(line)
    };
    assert.equal(await main({ FOUND: found }, fake), false);
    assert.match(logs[0], /entry 9 could not be checked: offline/);
    assert.equal(await main({ FOUND: path.join(dir, "none") }, { ...fake, log: () => {} }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the monitor searches only the identities a TV trusts, not scorecard or another ref", () => {
  const subject = new RegExp(subjectPattern(REPO));
  const base = `https://github.com/${REPO}/.github/workflows/`;
  for (const name of ["publish", "timestamp", "recovery"]) assert.match(base + name + ".yml@refs/heads/main", subject);
  assert.doesNotMatch(base + "scorecard.yml@refs/heads/main", subject);
  assert.doesNotMatch(base + "publish.yml@refs/heads/other", subject);
  assert.doesNotMatch(`https://github.com/tizenshelfXtizenshelf-catalog/.github/workflows/publish.yml@refs/heads/main`, subject);
});

test("the backlog is the log's growth since the saved checkpoint", () => {
  const checkpoint = (size) => `rekor.sigstore.dev - 1193050959916656506\\n${size}\\nroot=\\n\\n— rekor.sigstore.dev sig\\n`;
  assert.equal(backlog(checkpoint(100) + "\n" + checkpoint(4099678158) + "\n", 4148013467), 48335309);
  assert.equal(backlog("", 5), null);
  assert.throws(() => backlog(checkpoint(10), 5), /new shard/);
  assert.throws(() => backlog("garbage\n", 5), /no tree size/);
});
