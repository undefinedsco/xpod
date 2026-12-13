/**
 * The slice of `bun:test` this repository uses.
 *
 * `tests/bun/*` runs under `bun test`, not vitest, and the repository does not install `@types/bun`
 * (that would also add Bun's globals to every other program). Only the helpers the suite calls are
 * declared here; a Bun test API that is not listed should be a type error rather than an `any`.
 */
declare module 'bun:test' {
  type TestBody = () => void | Promise<void>;

  export interface Expectation {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toMatchObject(expected: unknown): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toThrow(expected?: string | RegExp): void;
    readonly not: Expectation;
    readonly resolves: Expectation;
    readonly rejects: Expectation;
  }

  type MethodKey<T> = { [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never }[keyof T];
  export interface MethodSpy<TImplementation> {
    mockImplementation(implementation: TImplementation): this;
    mockRestore(): void;
  }
  export function spyOn<T extends object, K extends MethodKey<T>>(target: T, key: K): MethodSpy<T[K]>;

  export function describe(name: string, body: TestBody): void;
  export function test(name: string, body: TestBody, timeout?: number): void;
  export namespace test {
    function each<Args extends readonly unknown[]>(cases: readonly Args[]):
      (name: string, body: (...args: [...Args]) => void | Promise<void>, timeout?: number) => void;
  }
  export const it: typeof test;
  export function beforeAll(body: TestBody): void;
  export function beforeEach(body: TestBody): void;
  export function afterEach(body: TestBody): void;
  export function afterAll(body: TestBody): void;
  export function expect(value: unknown, message?: string): Expectation;
}

/**
 * Bun's `import.meta` extensions.
 *
 * tsc knows the standard `import.meta` shape, and this repository deliberately does not install
 * `@types/bun` (that would put Bun's globals into every program), so the two members the scripts
 * actually use are declared here. Without them, the first Bun-run file that reaches the test
 * type-check gate cannot compile even though Bun executes it.
 */
interface ImportMeta {
  /** Absolute path of the directory containing the current module (Bun). */
  readonly dir: string;
  /** Whether this module is the process entry point (Bun). */
  readonly main: boolean;
}

/** Built-in TOML parsing used by Bun-only source-material scripts; no global Bun types. */
declare module 'bun' {
  export const TOML: { parse(input: string): unknown };
}
