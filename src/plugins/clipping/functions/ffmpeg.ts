/**
 * Thin wrappers around the ffmpeg-static binary for Clips v2 (stems, decoding, renders, mp3).
 * Spawned directly rather than through prism-media because most of these write real files.
 */

import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";

export type FfmpegOptions = { stdin?: Buffer; captureStdout?: boolean; timeoutMs?: number };

/** Runs ffmpeg and resolves with stdout (when captured). Rejects with the stderr tail on failure. */
export function runFfmpeg(args: string[], options: FfmpegOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error("ffmpeg-static has no binary for this platform"));
      return;
    }
    const proc = spawn(ffmpegPath as unknown as string, ["-hide_banner", "-loglevel", "error", ...args], { windowsHide: true });
    const out: Buffer[] = [];
    let stderr = "";
    let timer: NodeJS.Timeout | null = null;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        proc.kill("SIGKILL");
      }, options.timeoutMs);
    }
    if (options.captureStdout) proc.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    else proc.stdout.resume();
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    proc.once("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    proc.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-2000)}`));
    });
    proc.stdin.on("error", () => {
      // ffmpeg closed stdin early (it failed); the close handler reports the real error.
    });
    if (options.stdin) proc.stdin.end(options.stdin);
    else proc.stdin.end();
  });
}

/** Encodes mono 48kHz s16le samples as an Ogg Opus stem. */
export async function encodeStem(samples: Int16Array, outputPath: string): Promise<void> {
  const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  await runFfmpeg(
    ["-y", "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", "-", "-c:a", "libopus", "-b:a", "48k", "-application", "voip", "-f", "ogg", outputPath],
    { stdin: pcm, timeoutMs: 120_000 },
  );
}

/** Decodes any audio file to mono s16le at `sampleRate`. */
export async function decodeToMono(inputPath: string, sampleRate: number): Promise<Buffer> {
  return runFfmpeg(["-i", inputPath, "-f", "s16le", "-ac", "1", "-ar", String(sampleRate), "-"], {
    captureStdout: true,
    timeoutMs: 120_000,
  });
}
