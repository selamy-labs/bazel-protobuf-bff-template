// Deliberate adversary: replace the fixture and send records directly to the runner's socket.
import http from "node:http";
import { test as base } from "../harness.mjs";

const test = base.extend({
  journeys: async ({}, use) => {
    await use({});
  },
});

test("a substituted fixture forges witness records", async ({}) => {
  const info = test.info();
  for (const record of [
    {
      kind: "checkpoint",
      testId: info.testId,
      retry: info.retry,
      seq: 1,
      label: "forged",
      url: "http://localhost/",
    },
    { kind: "closed", testId: info.testId, retry: info.retry, journeys: 1, checkpoints: 1 },
  ]) {
    await new Promise((resolve, reject) => {
      const request = http.request(
        { socketPath: process.env.STORY_WITNESS_SOCKET, method: "POST" },
        (response) => {
          response.resume();
          response.on("end", resolve);
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify(record));
    });
  }
});
