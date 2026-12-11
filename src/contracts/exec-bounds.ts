/**
 * Platform bounds on one sandbox exec. Kept independent of the sandbox binding so
 * pure limit arithmetic (and tests) can read them without importing the
 * `cloudflare:workers` module.
 */

/**
 * Upper bound on a `runCommand` `stdin` payload. The pipe carries two payload
 * classes: the credential transport — at most MAX_KEYS_PER_PROVIDER keys of
 * MAX_PROVIDER_KEY_LENGTH per provider, over the BYOK allowlist plus
 * MAX_CUSTOM_PROVIDER_COUNT custom declarations (~1 MB worst case) — and the
 * runner-input document. This cap sits above both and fails closed BEFORE a
 * process starts, so a runaway payload can never reach the pipe.
 */
export const MAX_EXEC_STDIN_BYTES = 2 * 1024 * 1024;
