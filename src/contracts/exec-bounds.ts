/**
 * Platform bounds on one sandbox exec and its files. Kept independent of the
 * sandbox binding so pure limit arithmetic (and tests) can read them without
 * importing the `cloudflare:workers` module.
 */

/**
 * Upper bound on a `runCommand` `stdin` payload. The pipe carries the
 * CREDENTIAL transport only: at most MAX_KEYS_PER_PROVIDER keys of
 * MAX_PROVIDER_KEY_LENGTH per provider, over the BYOK allowlist plus
 * MAX_CUSTOM_PROVIDER_COUNT custom declarations (~1 MB worst case). The review
 * input no longer shares this channel — it is streamed to a sandbox file — so
 * this cap stays a credential bound and fails closed BEFORE a process starts.
 */
export const MAX_EXEC_STDIN_BYTES = 2 * 1024 * 1024;

/**
 * Platform hard cap on the runner-input document written to a sandbox file
 * (`Files.writeFile`, streamed; no base64, no exec argument, no stdin). 8 MiB
 * admits legitimate multi-megabyte review inputs — the PR diff itself is capped
 * at 2 MiB — while staying well inside the Worker's memory bound (the JSON,
 * its encoded bytes and the SDK's single streamed copy). This is a protocol
 * ceiling, not a tenant knob; a workspace's lower bound still applies.
 */
export const MAX_RUNNER_INPUT_FILE_BYTES = 8 * 1024 * 1024;
