import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { sdkOptions, type SdkModelConfig } from "./options.ts";
import type { ModelRunInput, ModelRunResult, ResponderModel } from "./runner.ts";

/**
 * The real head-responder model: a thin, read-only adapter over the Claude Agent SDK (book
 * sections 2.2, 3.4). This is the ONLY file that imports the SDK, so the rest of the
 * connector — and every test — runs without it, and the runner can be driven by a fake.
 *
 * Read-only is enforced three ways, none of them a bypass mode (hard rule): `permissionMode`
 * is "plan" (the SDK executes no tools), `permissionPrompts` is "none" (anything that would
 * prompt is denied, never approved), and the mutating tools are disallowed outright (see
 * `options.ts`). The
 * lead's API key is passed only in the child's environment; it is never logged.
 */

interface ResultMessage {
  type: "result";
  subtype: string;
  result?: string;
  total_cost_usd?: number;
}

function isResultMessage(m: unknown): m is ResultMessage {
  return typeof m === "object" && m !== null && (m as { type?: unknown }).type === "result";
}

export class SdkResponderModel implements ResponderModel {
  readonly #config: SdkModelConfig;

  constructor(config: SdkModelConfig) {
    this.#config = config;
  }

  async run(input: ModelRunInput): Promise<ModelRunResult> {
    const options: Options = sdkOptions(this.#config, input);
    let text = "";
    let costUsd = 0;
    for await (const message of query({ prompt: input.prompt, options })) {
      if (isResultMessage(message)) {
        if (typeof message.total_cost_usd === "number") costUsd = message.total_cost_usd;
        if (message.subtype === "success" && typeof message.result === "string") {
          text = message.result;
        }
      }
    }
    return { text, costUsd };
  }
}
