// Resolving the newest engine release: the /releases/latest redirect first,
// then the REST API, and a clear error when neither answers.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { resolveLatestTag, tagFromReleaseUrl } from "../dist/index.js";

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("reads the tag from a release URL", () => {
  assert.equal(tagFromReleaseUrl("https://github.com/o/r/releases/tag/v0.1.19"), "v0.1.19");
  assert.equal(tagFromReleaseUrl("https://github.com/o/r/releases"), null);
});

test("resolves the tag from the /releases/latest redirect", async () => {
  const s = await serve((req, res) => {
    assert.equal(req.method, "HEAD");
    res.writeHead(302, { Location: "https://github.com/o/r/releases/tag/v1.2.3" }).end();
  });
  try {
    assert.equal(await resolveLatestTag(s.base, s.base, "o/r"), "v1.2.3");
  } finally {
    s.close();
  }
});

test("falls back to the REST API when there is no redirect", async () => {
  const s = await serve((req, res) => {
    if (req.url === "/repos/o/r/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ tag_name: "v2.0.0" }));
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    assert.equal(await resolveLatestTag(s.base, s.base, "o/r"), "v2.0.0");
  } finally {
    s.close();
  }
});

test("throws when neither source yields a tag", async () => {
  const s = await serve((_req, res) => res.writeHead(500).end());
  try {
    await assert.rejects(resolveLatestTag(s.base, s.base, "o/r"), /Could not resolve the latest o\/r release/);
  } finally {
    s.close();
  }
});
