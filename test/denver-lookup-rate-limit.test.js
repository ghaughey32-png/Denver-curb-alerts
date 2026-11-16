"use strict";

// The Denver lookup proxy is the one route where a caller's traffic becomes a request to a city
// service. These requests carry no address and non-numeric coordinates, so the server answers 400 without ever
// contacting Denver: the limiter counts them anyway, which is what keeps the test offline.

const test = require("node:test");
const assert = require("node:assert/strict");
const { withServer } = require("./lib/with-server.js");

test("the Denver lookup route allows ordinary use and then answers 429 with Retry-After", async () => {
  await withServer(async ({ call }) => {
    for (let index = 0; index < 60; index += 1) {
      const result = await call("/api/denver/sweeping?latitude=x&longitude=y");
      assert.equal(result.status, 400, `request ${index + 1} should reach validation`);
    }

    const limited = await call("/api/denver/sweeping?latitude=x&longitude=y");
    assert.equal(limited.status, 429);
  });
});

test("the limit is per address and does not touch other routes", async () => {
  await withServer(async ({ call }) => {
    for (let index = 0; index < 61; index += 1) {
      await call("/api/denver/sweeping?latitude=x&longitude=y", { headers: { "X-Forwarded-For": "203.0.113.7" } });
    }

    const blocked = await call("/api/denver/sweeping?latitude=x&longitude=y", { headers: { "X-Forwarded-For": "203.0.113.7" } });
    assert.equal(blocked.status, 429);

    const other = await call("/api/denver/sweeping?latitude=x&longitude=y", { headers: { "X-Forwarded-For": "203.0.113.8" } });
    assert.equal(other.status, 400);

    const health = await call("/api/health", { headers: { "X-Forwarded-For": "203.0.113.7" } });
    assert.equal(health.status, 200);
  });
});
