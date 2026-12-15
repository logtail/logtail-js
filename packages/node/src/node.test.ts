import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import { PassThrough, Writable } from "stream";

import nock from "nock";
import { ILogtailLog, LogLevel } from "@logtail/types";

import { Node } from "./node";
import { Mock } from "jest-mock";

const endpoint = "https://s123456.eu-central-1a.betterstackdata.com";

/**
 * Create a log with a random string / current date
 */
function getRandomLog(message: string): Partial<ILogtailLog> {
  return {
    dt: new Date(),
    level: LogLevel.Info,
    message,
  };
}

describe("node tests", () => {
  it("should echo log if logtail sends 20x status code", async () => {
    nock(endpoint).post("/").reply(201);

    const message: string = String(Math.random());
    const expectedLog = getRandomLog(message);
    const node = new Node("valid source token", { endpoint, throwExceptions: true });
    const echoedLog = await node.log(message);
    expect(echoedLog.message).toEqual(expectedLog.message);
  });

  it("should throw error if logtail sends non 200 status code", async () => {
    nock(endpoint).post("/").reply(401);

    const node = new Node("invalid source token", { endpoint, throwExceptions: true });
    const message: string = String(Math.random);
    await expect(node.log(message)).rejects.toThrow();
  });

  it("should send to an ingesting host without a scheme over HTTPS", async () => {
    const scope = nock(endpoint).post("/").reply(201);

    const node = new Node("valid source token", {
      endpoint: "s123456.eu-central-1a.betterstackdata.com",
      throwExceptions: true,
    });
    await node.log("sent to a bare ingesting host");

    expect(scope.isDone()).toBe(true);
  });

  it("should log without an endpoint when logs are not sent to Better Stack", async () => {
    const node = new Node("valid source token", { sendLogsToBetterStack: false });

    const log = await node.log("not sent");

    expect(log.message).toEqual("not sent");
  });

  it("should not send a request when flushing with nothing logged", async () => {
    const scope = nock(endpoint).post("/").reply(201);

    const node = new Node("valid source token", { endpoint, throwExceptions: true });
    await node.flush();

    expect(scope.isDone()).toBe(false);
    nock.cleanAll();
  });

  it("should send one request when logs are flushed twice", async () => {
    const scope = nock(endpoint).post("/").times(2).reply(201);

    const node = new Node("valid source token", { endpoint, throwExceptions: true });
    const logged = node.log("flushed once");
    await node.flush();
    await logged;
    await node.flush();

    expect(scope.pendingMocks()).toHaveLength(1);
    nock.cleanAll();
  });

  it("should wait for a send already in flight when flushing", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true, batchSize: 1 });
    let finishSend = () => {};
    node.setSync((logs) => new Promise((resolve) => (finishSend = () => resolve(logs))));

    // The batch is full with one log, so it is sent right away
    const logged = node.log("in flight");
    let flushed = false;
    const flushing = node.flush().then(() => (flushed = true));
    await new Promise((resolve) => setImmediate(resolve));

    expect(flushed).toBe(false);
    finishSend();
    await flushing;
    await logged;
  });

  it("should send the logs of a failed send in flight again when flushing", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true, batchSize: 1 });
    const sent: string[] = [];
    let sends = 0;
    let failSend = () => {};
    node.setSync((logs) => {
      // The first send stays in flight until it fails, the retry goes through
      if (++sends === 1) {
        return new Promise((_resolve, reject) => (failSend = () => reject(new Error("sync failed"))));
      }
      sent.push(...logs.map((log) => log.message));
      return Promise.resolve(logs);
    });

    const logged = node.log("retried");
    const flushing = node.flush();
    failSend();
    await flushing;

    expect(sent).toEqual(["retried"]);
    await logged;
  });

  it("should resolve a flush when a send in flight fails", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true, batchSize: 1, retryCount: 0 });
    node.setSync(async () => {
      throw new Error("sync failed");
    });

    const logged = node.log("fails");

    await expect(node.flush()).resolves.toBeUndefined();
    await expect(logged).rejects.toThrow("sync failed");
  });

  it("should warn and echo log even with circular reference as context", async () => {
    nock(endpoint).post("/").reply(201);

    let circularContext: any = { foo: { value: 42 } };
    circularContext.foo.bar = circularContext;

    // Mock console warnings
    const originalConsoleWarn = console.warn;
    console.warn = jest.fn();

    const message: string = String(Math.random());
    const expectedLog = getRandomLog(message);
    const node = new Node("valid source token", { endpoint, throwExceptions: true });
    const echoedLog = await node.log(message, LogLevel.Info, circularContext);
    expect(echoedLog.message).toEqual(expectedLog.message);

    expect((console.warn as Mock).mock.calls).toHaveLength(1);
    expect((console.warn as Mock).mock.calls[0][0]).toBe(
      "Better Stack logger found a circular reference in a log's context and omitted it. Please do not use circular references in your logs.",
    );
    console.warn = originalConsoleWarn;
  });

  it("should enable piping logs to a writable stream", async () => {
    // Create a writable stream
    const writeStream = new Writable({
      write(chunk: any, encoding: string, callback: (error?: Error | null) => void): void {
        // Will be a buffered JSON string -- parse
        const log: ILogtailLog = JSON.parse(chunk.toString());

        // Expect the log to match the message
        expect(log.message).toEqual(message);

        callback();
      },
    });

    // Fixtures
    const logtail = new Node("test", { endpoint, throwExceptions: true });
    logtail.pipe(writeStream);

    const message = "This should be streamed";

    // Mock the sync method by simply returning the same logs
    logtail.setSync(async (logs) => logs);

    // Fire a log event
    await logtail.log(message);
  });

  it("should pipe logs to a writable file stream", async () => {
    // Create a temporary file name
    const temp = path.join(os.tmpdir(), `logtail_${Math.random()}`);

    // Create a write stream based on that temp file
    const writeStream = fs.createWriteStream(temp);

    // Create a Pass-through stream, to ensure multiplexing works
    const passThrough = new PassThrough();

    // Pass write stream to Better Stack
    const logtail = new Node("test", { endpoint, throwExceptions: true });
    logtail.pipe(passThrough).pipe(writeStream);

    // Mock the sync method by simply returning the same logs
    logtail.setSync(async (logs) => logs);

    // Create messages
    const messages = ["message 1", "message 2"];

    // Log messages
    await Promise.all(messages.map((msg) => logtail.log(msg)));

    writeStream.on("finish", () => {
      // Get the stored data, and translate back to JSON
      const data = fs
        .readFileSync(temp)
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      // Messages should match
      for (let i = 0; i < messages.length; i++) {
        expect(data[i].message).toEqual(messages[i]);
      }
    });

    writeStream.end();
  });

  it("should drop logs when queue limit is exceeded", async () => {
    let requestCount = 0;
    nock(endpoint)
      .post("/")
      .times(10)
      .delay(500) // 500ms delay
      .reply(201, () => {
        requestCount++;
      });

    const node = new Node("test-token", {
      endpoint,
      syncMax: 2, // Only 2 concurrent batches
      syncQueuedMax: 3, // Only 3 batches can be queued
      batchSize: 2, // Two logs per batch
      ignoreExceptions: true, // Do not print the exceptions to console during test
      retryCount: 0,
    });

    // Send 24 logs rapidly
    const promises = [];
    for (let i = 0; i < 24; i++) {
      promises.push(node.log(`Message ${i}`));
    }

    // Wait a bit for queue processing
    await new Promise((resolve) => setTimeout(resolve, 100));

    // 2 immediate batches of 2
    expect(requestCount).toBe(2);
    // which haven't synced yet
    expect(node.synced).toBe(0);
    // 24 logs in total - 2 immediate batches of 2 - 3 queued batches of 2
    expect(node.dropped).toBe(14);

    // Wait for the queue to finish
    await Promise.all(promises);

    // 2 immediate batches of 2 + 3 queued batches of 2
    expect(requestCount).toBe(5);
    expect(node.synced).toBe(10);
    // 24 in total - 5 done batches of 2
    expect(node.dropped).toBe(14);
  });

  it("should timeout when request takes longer than configured timeout", async () => {
    // Mock a slow endpoint
    nock(endpoint)
      .post("/")
      .delay(300) // 300ms delay
      .reply(201);

    const node = new Node("test-token", {
      endpoint,
      timeout: 200, // 200ms timeout
      throwExceptions: true,
      retryCount: 0,
    });

    // This should timeout
    await expect(node.log("Test message")).rejects.toThrow("Request timeout after 200ms");
  });

  it("should complete successfully when request is within timeout", async () => {
    // Mock a normal endpoint
    nock(endpoint)
      .post("/")
      .delay(100) // 100ms delay
      .reply(201);

    const node = new Node("test-token", {
      endpoint,
      timeout: 1000, // 1s timeout
      throwExceptions: true,
      retryCount: 0,
    });

    // This should succeed
    const result = await node.log("Test message");
    expect(result).toHaveProperty("message", "Test message");
  });

  it("should work without timeout when timeout is 0", async () => {
    // Mock a slow endpoint
    nock(endpoint)
      .post("/")
      .delay(100) // 100ms delay
      .reply(200);

    const node = new Node("test-token", {
      endpoint,
      timeout: 0, // No timeout
      throwExceptions: true,
      retryCount: 0,
    });

    // This should complete despite the delay
    const result = await node.log("Test message");
    expect(result).toHaveProperty("message", "Test message");
  });

  it("should resolve a flush waiting to retry a failed send when another flush sends its logs", async () => {
    // An endpoint of its own, so that requests left over from other tests don't use up these replies
    const scope = nock("https://flush-retry.example.com").post("/").reply(500).post("/").reply(202);

    const node = new Node("valid source token", { endpoint: "https://flush-retry.example.com" });
    node.info("first");
    // The send fails, so this flush waits for the batch interval to retry
    const firstFlush = node.flush();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Another flush runs during the wait, e.g. from a second shutdown handler
    node.info("second");
    const secondFlush = node.flush();

    const flushed = Promise.all([firstFlush, secondFlush]).then(() => "flushed");
    const timedOut = new Promise((resolve) => setTimeout(() => resolve("timed out"), 500));
    expect(await Promise.race([flushed, timedOut])).toEqual("flushed");
    expect(scope.isDone()).toBe(true);
  });

  it("should skip stack context capture when captureStackContext is false", async () => {
    nock(endpoint).post("/").reply(201);

    const node = new Node("test-token", {
      endpoint,
      captureStackContext: false,
      throwExceptions: true,
    });

    const result = await node.log("test message");

    expect(result.message).toBe("test message");
    expect(result.context).toBeUndefined();
  });

  it("should include stack context by default", async () => {
    nock(endpoint).post("/").reply(201);

    const node = new Node("test-token", {
      endpoint,
      throwExceptions: true,
    });

    const result = await node.log("test message");

    expect(result.message).toBe("test message");
    expect(result.context).toBeDefined();
    expect(result.context.runtime).toBeDefined();
  });

  it("should include stack context when captureStackContext is explicitly true", async () => {
    nock(endpoint).post("/").reply(201);

    const node = new Node("test-token", {
      endpoint,
      captureStackContext: true,
      throwExceptions: true,
    });

    const result = await node.log("test message");

    expect(result.message).toBe("test message");
    expect(result.context).toBeDefined();
    expect(result.context.runtime).toBeDefined();
  });

  it("should keep an Error passed as context in the error field, next to the stack context", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true });
    node.setSync(async (logs) => logs);

    const log = await node.error("boom", new Error("bad thing"));

    expect(log.message).toBe("boom");
    expect(log.error).toEqual({
      name: "Error",
      message: "bad thing",
      stack: expect.stringMatching(/^Error: bad thing\n    at /),
    });
    expect(log.context.runtime.file).toMatch(/node\.test\.ts$/);
  });

  it("should keep a context that is not an object in the extra field, next to the stack context", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true });
    node.setSync(async (logs) => logs);

    const log = await node.log("boom", LogLevel.Info, "some detail" as any);

    expect(Object.keys(log).sort()).toEqual(["context", "dt", "extra", "level", "message"]);
    expect(log.extra).toBe("some detail");
    expect(log.context.runtime.file).toMatch(/node\.test\.ts$/);
  });

  it("should reuse one connection for consecutive sends", async () => {
    // nock's interception opens a new socket for each request, so let these requests through to the real server
    nock.restore();
    let connections = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(202, { "Content-Type": "application/json" }).end('{"status":"ok"}'));
    });
    server.on("connection", () => connections++);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const { port } = server.address() as AddressInfo;
      const node = new Node("valid source token", {
        endpoint: `http://127.0.0.1:${port}`,
        throwExceptions: true,
        captureStackContext: false,
      });
      for (let i = 0; i < 3; i++) {
        await node.log(`send ${i}`);
      }

      expect(node.synced).toBe(3);
      expect(connections).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      nock.activate();
    }
  });
});

describe("replaceConsoleMethods", () => {
  it("should point the runtime context of forwarded console calls at the caller", async () => {
    const node = new Node("test", { endpoint, throwExceptions: true });
    const logs: ILogtailLog[] = [];
    node.setSync(async (batch) => {
      logs.push(...batch);
      return batch;
    });
    jest.spyOn(console, "info").mockImplementation(() => {});

    node.replaceConsoleMethods();
    try {
      console.info("Forwarded");
      await node.flush();
    } finally {
      node.restoreConsoleMethods();
      jest.restoreAllMocks();
    }

    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe("Forwarded");
    expect(logs[0].context.runtime.file).toMatch(/node\.test\.ts$/);
  });
});
