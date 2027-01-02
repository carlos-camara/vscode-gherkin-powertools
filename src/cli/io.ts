/**
 * Bounded, backpressure-aware stream writer for standalone CLI output.
 *
 * Ensures large machine-readable payloads (SARIF, JSON, Markdown) are completely
 * written and drained before the process terminates, and propagates broken-pipe
 * or premature-close errors instead of silently exiting with code 0.
 */

export const DEFAULT_CLI_WRITE_CHUNK_BYTES = 64 * 1024;

function createBrokenPipeError(message: string): NodeJS.ErrnoException {
    const err = new Error(message) as NodeJS.ErrnoException;
    err.code = 'EPIPE';
    return err;
}

function writeChunkAndDrain(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const writable = stream as NodeJS.WritableStream & {
            destroyed?: boolean;
            writableEnded?: boolean;
            writableFinished?: boolean;
            off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
            removeListener: (event: string, listener: (...args: unknown[]) => void) => unknown;
        };

        if (writable.destroyed || writable.writableEnded) {
            reject(createBrokenPipeError('Output stream closed before write could start.'));
            return;
        }

        let settled = false;
        let callbackDone = false;
        let needsDrain = false;
        let drained = false;

        const detach = (event: string, fn: (...args: unknown[]) => void) => {
            if (typeof writable.off === 'function') {
                writable.off(event, fn);
            } else {
                writable.removeListener(event, fn);
            }
        };

        const cleanup = () => {
            detach('error', onError);
            detach('close', onClose);
            detach('drain', onDrain);
        };

        const fail = (err: unknown) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        const maybeResolve = () => {
            if (settled) {
                return;
            }
            if (callbackDone && (!needsDrain || drained)) {
                settled = true;
                cleanup();
                resolve();
            }
        };

        const onError = (err: unknown) => {
            fail(err);
        };

        const onClose = () => {
            if (!callbackDone || (needsDrain && !drained)) {
                fail(createBrokenPipeError('Output stream closed before flushing completed.'));
            }
        };

        const onDrain = () => {
            drained = true;
            maybeResolve();
        };

        stream.on('error', onError);
        stream.on('close', onClose);

        try {
            const canContinue = stream.write(chunk, (cbErr?: Error | null) => {
                if (cbErr) {
                    fail(cbErr);
                    return;
                }
                callbackDone = true;
                maybeResolve();
            });
            if (!canContinue) {
                needsDrain = true;
                stream.once('drain', onDrain);
            }
        } catch (syncErr) {
            fail(syncErr);
        }
    });
}

/**
 * Writes the full UTF-8 representation of `text` to `stream` in bounded byte chunks,
 * waiting for every write callback and `drain` event before resolving.
 */
export async function writeAllToStream(
    stream: NodeJS.WritableStream,
    text: string,
    chunkBytes: number = DEFAULT_CLI_WRITE_CHUNK_BYTES
): Promise<void> {
    if (!text) {
        return;
    }
    const payload = Buffer.from(text, 'utf8');
    const step = Number.isFinite(chunkBytes) && chunkBytes > 0 ? Math.floor(chunkBytes) : DEFAULT_CLI_WRITE_CHUNK_BYTES;
    for (let offset = 0; offset < payload.length; offset += step) {
        const end = Math.min(offset + step, payload.length);
        await writeChunkAndDrain(stream, payload.subarray(offset, end));
    }
}

/**
 * Best-effort writer for diagnostic streams (`stderr`): flushes completely when
 * possible and suppresses secondary stream-closed errors so the primary exit
 * status is preserved.
 */
export async function writeAllToStreamBestEffort(
    stream: NodeJS.WritableStream,
    text: string,
    chunkBytes: number = DEFAULT_CLI_WRITE_CHUNK_BYTES
): Promise<void> {
    try {
        await writeAllToStream(stream, text, chunkBytes);
    } catch {
        // Diagnostic stream may already be closed by the consumer
    }
}
