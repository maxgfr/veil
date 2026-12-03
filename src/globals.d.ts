/** Replaced at build time by scripts/build.ts. */
declare const __E2EE_WORKER_URL__: string;
/** The passphrase's Argon2id worker; undefined outside a build (unit tests). */
declare const __KDF_WORKER_URL__: string | undefined;
/** RNNoise's worklet and binaries, fetched only when strong noise reduction is on. */
declare const __NOISE_ASSETS__: { worklet: string; wasm: string; simd: string };
declare const __SW_VERSION__: string;
declare const __PRECACHE__: string[];
