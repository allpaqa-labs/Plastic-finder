// Token estimation via gpt-tokenizer, sampling large inputs so runtime stays bounded.
import { encode } from "gpt-tokenizer";
import type { Message } from "../model/types.ts";

/** Count exactly via BPE up to this length; beyond it, extrapolate from head and tail samples. */
const EXACT_LIMIT_CHARS = 200_000;
const SAMPLE_HALF_CHARS = 40_000;
const PER_MESSAGE_OVERHEAD = 8;

export function countTokens(text: string): number {
  if (!text) return 0;
  if (text.length <= EXACT_LIMIT_CHARS) return encode(text).length;
  const head = encode(text.slice(0, SAMPLE_HALF_CHARS)).length;
  const tail = encode(text.slice(-SAMPLE_HALF_CHARS)).length;
  return Math.ceil(((head + tail) / (SAMPLE_HALF_CHARS * 2)) * text.length);
}

export function estimateMessageTokens(message: Message): number {
  let total = PER_MESSAGE_OVERHEAD;
  if (message.role === "assistant") {
    if (message.content) total += countTokens(message.content);
    if (message.reasoning) total += countTokens(message.reasoning);
    for (const call of message.toolCalls) {
      total += countTokens(call.name) + countTokens(call.arguments) + 8;
    }
    return total;
  }
  return total + countTokens(message.content);
}
