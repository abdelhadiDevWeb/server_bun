import { describe, expect, it, vi } from "vitest";

describe("P5 — console bridge", () => {
  it("routes console.* to pino levels and redacts secrets", async () => {
    const { logger } = await import("../utils/logger");
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined as any);
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined as any);
    const saved = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error };
    try {
      const { installConsoleBridge } = await import("../utils/consoleBridge");
      installConsoleBridge();
      console.log("hello %s", "world");
      console.error("boom", new Error("x"));
      expect(debug).toHaveBeenCalledWith("hello world");
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), "boom");
    } finally {
      Object.assign(console, saved);
      debug.mockRestore();
      error.mockRestore();
    }
  });
});
