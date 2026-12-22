import { fileURLToPath } from "node:url";

/** The path of a module next to the caller, which is `.ts` in the source tree and `.js` once built. */
export function siblingFile(callerUrl: string, relative: string): string {
  return fileURLToPath(new URL(relative + (callerUrl.endsWith(".ts") ? ".ts" : ".js"), callerUrl));
}
