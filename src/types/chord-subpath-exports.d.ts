/**
 * The API build uses pre-exports Node resolution. Reuse the public context
 * subpath's published declarations while keeping its runtime import intact.
 */
declare module '@earendil-works/chord/context' {
  export { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/dist/context/index.js';
}
