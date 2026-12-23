import { format } from "node:util";
import { logger } from "./logger";

/**
 * Route console.* through pino so legacy calls get structured JSON, log levels and
 * redaction. console.log/info/debug become `debug` (hidden at the default `info` level in
 * production), warn → warn, error → error. Installed by index.ts only (not in tests).
 */
export function installConsoleBridge(): void {
  if (process.env.CONSOLE_BRIDGE === "off") return;
  const toPino = (level: "debug" | "warn" | "error") => (...args: unknown[]) => {
    const err = args.find((a): a is Error => a instanceof Error);
    const msg = format(...args.filter((a) => a !== err));
    if (err) logger[level]({ err }, msg);
    else logger[level](msg);
  };
  console.log = toPino("debug");
  console.info = toPino("debug");
  console.debug = toPino("debug");
  console.warn = toPino("warn");
  console.error = toPino("error");
}
