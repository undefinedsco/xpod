/**
 * The API build uses pre-exports Node resolution. Reuse the public subpaths'
 * published declarations while keeping their runtime imports intact.
 */
declare module '@earendil-works/pi-ai/models' {
  export { createModels, createProvider, hasApi } from '@earendil-works/pi-ai';
}

declare module '@earendil-works/pi-ai/api/anthropic-messages' {
  import type {
    AnthropicOptions,
    SimpleStreamOptions,
    StreamFunction,
  } from '@earendil-works/pi-ai';

  // The published declaration imports the vendor SDK and `.ts`-suffixed
  // relatives, which pre-exports Node resolution cannot follow. Restate the two
  // entry points against the root package's exported types instead.
  export const stream: StreamFunction<'anthropic-messages', AnthropicOptions>;
  export const streamSimple: StreamFunction<'anthropic-messages', SimpleStreamOptions>;
}

declare module '@earendil-works/pi-ai/api/openai-completions' {
  export { stream, streamSimple } from '@earendil-works/pi-ai/dist/api/openai-completions.js';
  export type { OpenAICompletionsOptions } from '@earendil-works/pi-ai/dist/api/openai-completions.js';
}

declare module '@earendil-works/pi-ai/api/openai-responses' {
  export { stream } from '@earendil-works/pi-ai/dist/api/openai-responses.js';
  export type { OpenAIResponsesOptions } from '@earendil-works/pi-ai/dist/api/openai-responses.js';
}

declare module '@earendil-works/pi-ai/utils/transcript' {
  export { normalizeContext } from '@earendil-works/pi-ai/dist/utils/transcript.js';
  export type { TranscriptContext } from '@earendil-works/pi-ai/dist/utils/transcript.js';
}

declare module '@earendil-works/pi-ai/utils/version' {
  export { PI_AI_VERSION } from '@earendil-works/pi-ai/dist/utils/version.js';
}
