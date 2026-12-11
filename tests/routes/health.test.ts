import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it, mock } from "node:test";

import express from "express";
import mongoose from "mongoose";

import { fakeAppEnv } from "../helpers/fake-env.js";

// env.ts reads process.env (and dotenv) when first imported, so the fake
// config must be in place before the route module is loaded.
Object.assign(process.env, fakeAppEnv());
const { healthRouter } = await import("../../src/routes/health/index.js");
const { connectToMongoDb, disconnectFromMongoDB } = await import(
  "../../src/infrastructure/database/mongodb.js"
);

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use("/health", healthRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

afterEach(async () => {
  await disconnectFromMongoDB();
  mock.restoreAll();
});

// The route imports isMongoDBReady as an ESM named binding, which mock.method
// cannot replace and mock.module only can behind --experimental-test-module-mocks.
// So the real isMongoDBReady runs against a fake Db handed over by a stubbed
// mongoose.connect: no network, no database.
let pingAnswers: boolean;

async function connectFakeMongoDB() {
  pingAnswers = true;
  const fakeDb = {
    command: async () => {
      if (!pingAnswers) throw new Error("fake ping failed");
      return { ok: 1 };
    },
  };
  mock.method(mongoose, "connect", async () => {
    Object.defineProperty(mongoose.connection, "db", { value: fakeDb, configurable: true });
    return mongoose;
  });
  mock.method(mongoose, "disconnect", async () => {
    Reflect.deleteProperty(mongoose.connection, "db");
  });
  await connectToMongoDb();
}

async function getJson(path: string) {
  const response = await fetch(`${baseUrl}${path}`);
  return { status: response.status, body: await response.json() };
}

describe("GET /health/live", () => {
  it("returns 200 with status, service name and numeric uptime", async () => {
    const { status, body } = await getJson("/health/live");
    assert.equal(status, 200);
    assert.equal(body.data.status, "ok");
    assert.equal(body.data.service, "non-custodial-crypto-invoicing-api");
    assert.equal(typeof body.data.uptimeSeconds, "number");
    assert.ok(Number.isFinite(body.data.uptimeSeconds));
  });
});

describe("GET /health/ready", () => {
  it("returns 200 with mongodb available when MongoDB answers the ping", async () => {
    await connectFakeMongoDB();
    const { status, body } = await getJson("/health/ready");
    assert.equal(status, 200);
    assert.equal(body.data.status, "ready");
    assert.equal(body.data.checks.mongodb, "available");
  });

  it("returns 503 with mongodb unavailable when the ping fails", async () => {
    await connectFakeMongoDB();
    pingAnswers = false;
    const { status, body } = await getJson("/health/ready");
    assert.equal(status, 503);
    assert.equal(body.data.status, "not_ready");
    assert.equal(body.data.checks.mongodb, "unavailable");
  });

  it("returns 503 with mongodb unavailable when never connected", async () => {
    const { status, body } = await getJson("/health/ready");
    assert.equal(status, 503);
    assert.equal(body.data.status, "not_ready");
    assert.equal(body.data.checks.mongodb, "unavailable");
  });
});
