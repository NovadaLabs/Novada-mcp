/** Everything that identifies one cacheable extract result. */
export interface CacheKeyInput {
    url: string;
    renderMode: string;
    format: string;
    fields?: string[];
    /** Every other result-shaping input. undefined/null values are omitted, so an absent option and an unset one key the same. */
    options?: Readonly<Record<string, unknown>>;
    /** Caller-identity material (API key, scoped credentials). Hashed into the key; never stored raw. */
    caller?: ReadonlyArray<string | null | undefined>;
}
export declare function getCached(k: CacheKeyInput): string | null;
export declare function setCached(k: CacheKeyInput, result: string): void;
/**
 * Clear the entire session cache. Primarily for tests: vitest runs many cases
 * in one process, and a success cached under url+mode+format would short-circuit
 * a later test that reuses the same URL (the axios mock is never consulted).
 * Call in a beforeEach so each test starts from a cold cache.
 */
export declare function clearCache(): void;
/** Test seam (0.9.57): the stored keys, to prove no raw caller secret is ever part of one. */
export declare function __cacheKeysForTest(): string[];
//# sourceMappingURL=session-cache.d.ts.map