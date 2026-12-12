import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { callWithRetry, mapGenAIError } from "../lib/genai";

describe("model service failures", () => {
  it("recognizes the actual Gemini deadline error with or without a numeric status", () => {
    const message = '{"error":{"code":504,"message":"Deadline expired before operation could complete.","status":"DEADLINE_EXCEEDED"}}';
    for (const error of [Object.assign(new Error(message), { status: 504 }), new Error(message),
      new Error("Deadline expired before operation could complete.")]) {
      const result = mapGenAIError(error);
      assert.equal(result.httpStatus, 504);
      assert.equal(result.code, "MODEL_TIMEOUT");
      assert.ok(result.userMessage.includes("超时"));
    }
  });

  it("retries transient upstream 5xx failures within the attempt limit", async () => {
    for (const status of [500, 502, 503, 504]) {
      let attempts = 0;
      const result = await callWithRetry(async () => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("Temporary model failure"), { status });
        return "recovered";
      }, [0]);
      assert.equal(result, "recovered");
      assert.equal(attempts, 2);
    }
  });

  it("does not retry authentication or invalid-argument errors", async () => {
    for (const status of [400, 401, 403]) {
      let attempts = 0;
      const failure = Object.assign(new Error("Permanent request failure"), { status });
      await assert.rejects(callWithRetry(async () => { attempts++; throw failure; }, [0]), (error) => error === failure);
      assert.equal(attempts, 1);
    }
  });
});
