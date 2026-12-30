import { AiSdkClient, type AiSdkOptions } from "./ai-sdk.ts";

export { costUsd, isPeak, type Prices, type TimeLimits } from "./ai-sdk.ts";

export type DeepSeekOptions = Omit<AiSdkOptions, "provider">;

export class DeepSeekClient extends AiSdkClient {
  constructor(options: DeepSeekOptions) {
    super({ ...options, provider: "deepseek" });
  }
}
