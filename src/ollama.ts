/**
 * Minimal Ollama HTTP client — zero dependencies beyond Node fetch.
 * Auto-starts Ollama and auto-pulls models when needed.
 * All HTTP calls use AbortController timeouts to prevent silent hangs.
 */

import { execSync, spawn } from "node:child_process";
import { PolyglotError } from "./errors.js";
import { ollamaSemaphore } from "./semaphore.js";
import { MIN_NUM_PREDICT, estimateTokens, resolveNumCtx } from "./numCtx.js";

export { DEFAULT_NUM_CTX, MIN_NUM_PREDICT, estimateTokens, numPredictFor, resolveNumCtx } from "./numCtx.js";

/** Default timeout for generate calls (300s — covers cold-load + inference on large READMEs). */
const GENERATE_TIMEOUT_MS = 300_000;
/** Timeout for lightweight API calls (list, tags). */
const API_TIMEOUT_MS = 10_000;
/** Timeout for model pulls (10 min — large models over slow connections). */
const PULL_TIMEOUT_MS = 600_000;
/** Max retries for retryable errors. */
const MAX_RETRIES = 2;
/** Base delay between retries in ms (doubles each attempt). */
const RETRY_BASE_DELAY_MS = 1_000;

export interface OllamaGenerateRequest {
  model: string;
  prompt: string;
  stream?: boolean;
  options?: {
    temperature?: number;
    num_predict?: number;
    num_ctx?: number;
    top_p?: number;
  };
}

export interface OllamaGenerateResponse {
  model: string;
  response: string;
  done: boolean;
  /** "length" when the output hit num_predict: the text is cut short. */
  done_reason?: string;
  total_duration?: number;
  load_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

/** Callback fired for each streaming token. */
export type StreamCallback = (token: string) => void;

export interface OllamaStreamChunk {
  model: string;
  response: string;
  done: boolean;
}

export interface OllamaModel {
  name: string;
  size: number;
  digest: string;
}

export class OllamaClient {
  private baseUrl: string;
  private apiKey?: string;
  /** True when authenticating to a remote (cloud) host with a Bearer key. */
  readonly cloud: boolean;
  private verifiedRunning = false;
  private verifiedModels = new Set<string>();
  constructor(baseUrl: string = process.env.OLLAMA_HOST || "http://localhost:11434") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    const key = process.env.OLLAMA_API_KEY?.trim();
    // Attach the Bearer key only to a NON-loopback host — local Ollama 403s on
    // an auth header. This enables Ollama Cloud (https://ollama.com) when both
    // OLLAMA_HOST and OLLAMA_API_KEY are set, with zero change to local use.
    this.cloud =
      Boolean(key) &&
      !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(this.baseUrl);
    this.apiKey = this.cloud ? key : undefined;
  }

  /** Request headers, adding cloud Bearer auth when configured. */
  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(extra ?? {}),
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  /**
   * Pin the request's window: num_ctx is always sent (so the server's own default can
   * never decide it), and a prompt that leaves no room for the output is refused here,
   * before any bytes go out. A request without num_predict gets what the window leaves.
   */
  private withContext(req: OllamaGenerateRequest): OllamaGenerateRequest {
    const numCtx = req.options?.num_ctx ?? resolveNumCtx(req.model);
    const promptTokens = estimateTokens(req.prompt);
    let numPredict = req.options?.num_predict;
    if (numPredict === undefined) numPredict = numCtx - promptTokens;
    if (promptTokens + numPredict > numCtx || numPredict < MIN_NUM_PREDICT) {
      throw new PolyglotError({
        code: "PROMPT_EXCEEDS_CONTEXT",
        message: `Prompt of about ${promptTokens} tokens plus num_predict ${numPredict} does not fit num_ctx ${numCtx}.`,
        hint: "Use a smaller batch or raise POLYGLOT_NUM_CTX together with the server's OLLAMA_CONTEXT_LENGTH.",
        retryable: false,
      });
    }
    return { ...req, options: { ...req.options, num_ctx: numCtx, num_predict: numPredict } };
  }

  /**
   * Generate a completion with automatic retry for retryable errors.
   * Retries up to MAX_RETRIES times with exponential backoff.
   * Guarded by the global concurrency semaphore.
   */
  async generate(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse> {
    req = this.withContext(req);
    const release = await ollamaSemaphore.acquire();
    try {
      return await this._generateWithRetry(req);
    } finally {
      release();
    }
  }

  /** @internal Retry wrapper — called inside semaphore guard. */
  private async _generateWithRetry(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse> {
    let lastError: PolyglotError | undefined;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this._generate(req);
      } catch (err) {
        if (err instanceof PolyglotError && err.retryable && attempt < MAX_RETRIES) {
          lastError = err;
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
          process.stderr.write(
            `Retryable error (${err.code}), retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})...\n`
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }
    // Should never reach here, but just in case
    throw lastError;
  }

  /** @internal Single generate attempt — no retry. */
  private async _generate(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GENERATE_TIMEOUT_MS);
    timer.unref?.();
    const startMs = Date.now();

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/generate`, {
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ ...req, stream: false }),
        signal: controller.signal,
      });
    } catch (err) {
      const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new PolyglotError({
          code: "OLLAMA_TIMEOUT",
          message: `Ollama generate timed out after ${elapsed}s (model: ${req.model}).`,
          hint: "Restart Ollama, reduce parallelism, or use a smaller model (translategemma:4b).",
          retryable: true,
        });
      }
      if (err instanceof TypeError && String(err.message).includes("fetch")) {
        throw new PolyglotError({
          code: "OLLAMA_UNAVAILABLE",
          message: "Cannot connect to Ollama.",
          hint: "Is it running? Start with: ollama serve",
          retryable: true,
        });
      }
      throw new PolyglotError({
        code: "NETWORK_ERROR",
        message: `Network error reaching Ollama after ${elapsed}s.`,
        hint: "Check that Ollama is running and responsive.",
        cause: err instanceof Error ? err : undefined,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 404 && body.includes("not found")) {
        throw new PolyglotError({
          code: "MODEL_NOT_FOUND",
          message: `Model "${req.model}" not found.`,
          hint: `Pull it with: ollama pull ${req.model}`,
          retryable: false,
        });
      }
      throw new PolyglotError({
        code: "OLLAMA_ERROR",
        message: `Ollama error (HTTP ${res.status}, model: ${req.model}).`,
        hint: body.slice(0, 200),
        retryable: res.status >= 500,
      });
    }
    return res.json() as Promise<OllamaGenerateResponse>;
  }

  /**
   * Generate a completion with streaming — yields tokens as they arrive.
   * Collects the full response and returns it, while calling onToken for each chunk.
   * Uses retry logic identical to generate().
   * Guarded by the global concurrency semaphore.
   */
  async generateStream(
    req: OllamaGenerateRequest,
    onToken: StreamCallback
  ): Promise<OllamaGenerateResponse> {
    req = this.withContext(req);
    const release = await ollamaSemaphore.acquire();
    try {
      return await this._generateStreamWithRetry(req, onToken);
    } finally {
      release();
    }
  }

  /** @internal Retry wrapper for streaming — called inside semaphore guard. */
  private async _generateStreamWithRetry(
    req: OllamaGenerateRequest,
    onToken: StreamCallback
  ): Promise<OllamaGenerateResponse> {
    let lastError: PolyglotError | undefined;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this._generateStream(req, onToken);
      } catch (err) {
        if (err instanceof PolyglotError && err.retryable && attempt < MAX_RETRIES) {
          lastError = err;
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
          process.stderr.write(
            `Retryable error (${err.code}), retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})...\n`
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  /** @internal Single streaming generate attempt. */
  private async _generateStream(
    req: OllamaGenerateRequest,
    onToken: StreamCallback
  ): Promise<OllamaGenerateResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GENERATE_TIMEOUT_MS);
    timer.unref?.();
    const startMs = Date.now();

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/generate`, {
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ ...req, stream: true }),
        signal: controller.signal,
      });
    } catch (err) {
      const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new PolyglotError({
          code: "OLLAMA_TIMEOUT",
          message: `Ollama generate timed out after ${elapsed}s (model: ${req.model}).`,
          hint: "Restart Ollama, reduce parallelism, or use a smaller model (translategemma:4b).",
          retryable: true,
        });
      }
      if (err instanceof TypeError && String(err.message).includes("fetch")) {
        throw new PolyglotError({
          code: "OLLAMA_UNAVAILABLE",
          message: "Cannot connect to Ollama.",
          hint: "Is it running? Start with: ollama serve",
          retryable: true,
        });
      }
      throw new PolyglotError({
        code: "NETWORK_ERROR",
        message: `Network error reaching Ollama after ${elapsed}s.`,
        hint: "Check that Ollama is running and responsive.",
        cause: err instanceof Error ? err : undefined,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 404 && body.includes("not found")) {
        throw new PolyglotError({
          code: "MODEL_NOT_FOUND",
          message: `Model "${req.model}" not found.`,
          hint: `Pull it with: ollama pull ${req.model}`,
          retryable: false,
        });
      }
      throw new PolyglotError({
        code: "OLLAMA_ERROR",
        message: `Ollama error (HTTP ${res.status}, model: ${req.model}).`,
        hint: body.slice(0, 200),
        retryable: res.status >= 500,
      });
    }

    // Read NDJSON stream
    const reader = res.body?.getReader();
    if (!reader) {
      throw new PolyglotError({
        code: "OLLAMA_ERROR",
        message: "Ollama returned no response body for streaming.",
        retryable: true,
      });
    }

    const decoder = new TextDecoder();
    let buf = "";
    let fullResponse = "";
    let lastChunk: OllamaGenerateResponse | undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const chunk = JSON.parse(line) as OllamaStreamChunk;
            if (chunk.response) {
              fullResponse += chunk.response;
              onToken(chunk.response);
            }
            if (chunk.done) {
              // The final chunk has metadata
              lastChunk = JSON.parse(line) as OllamaGenerateResponse;
              lastChunk.response = fullResponse;
            }
          } catch { /* skip malformed NDJSON lines */ }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return lastChunk ?? {
      model: req.model,
      response: fullResponse,
      done: true,
    };
  }

  async listModels(): Promise<OllamaModel[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Ollama list failed (${res.status})`);
      }
      const data = (await res.json()) as { models: OllamaModel[] };
      return data.models;
    } finally {
      clearTimeout(timer);
    }
  }

  async isAvailable(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    timer.unref?.();
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }


  async hasModel(name: string): Promise<boolean> {
    const models = await this.listModels();
    return models.some(
      (m) => m.name === name || m.name.startsWith(name + ":")
    );
  }

  /**
   * Combined readiness check: verifies Ollama is reachable and `model` is
   * available in a single `/api/tags` probe, caching verified state on this
   * client instance so multi-language and fallback retries skip repeated probes.
   */
  async ensureReady(model: string): Promise<"ok" | "ollama_unavailable" | "model_pull_failed"> {
    if (this.verifiedRunning && (this.cloud || this.verifiedModels.has(model))) {
      return "ok";
    }
    if (this.cloud) {
      if (!(await this.ensureRunning())) return "ollama_unavailable";
      this.verifiedRunning = true;
      return "ok";
    }
    try {
      const models = await this.listModels();
      this.verifiedRunning = true;
      if (models.some((m) => m.name === model || m.name.startsWith(model + ":"))) {
        this.verifiedModels.add(model);
        return "ok";
      }
      if (!(await this.ensureModel(model))) return "model_pull_failed";
      this.verifiedModels.add(model);
      return "ok";
    } catch {
      if (!(await this.ensureRunning())) return "ollama_unavailable";
      this.verifiedRunning = true;
      if (!(await this.ensureModel(model))) return "model_pull_failed";
      this.verifiedModels.add(model);
      return "ok";
    }
  }

  /** Start Ollama if not already running. Returns true if it became available. */
  async ensureRunning(): Promise<boolean> {
    if (await this.isAvailable()) return true;

    // Try to find the ollama binary
    let ollamaPath = "ollama";
    try {
      // On Windows, Ollama installs to a known location
      if (process.platform === "win32") {
        const localApp = process.env.LOCALAPPDATA ?? "";
        const candidates = [
          `${localApp}\\Programs\\Ollama\\ollama.exe`,
          `${localApp}\\Ollama\\ollama.exe`,
          "ollama",
        ];
        for (const c of candidates) {
          try {
            execSync(`"${c}" --version`, { stdio: "ignore" });
            ollamaPath = c;
            break;
          } catch { /* try next */ }
        }
      }
    } catch { /* use default */ }

    // Spawn ollama serve in the background
    try {
      const child = spawn(ollamaPath, ["serve"], {
        detached: true,
        stdio: "ignore",
        ...(process.platform === "win32" ? { shell: true } : {}),
      });
      child.unref();
    } catch {
      return false;
    }

    // Wait up to 10 seconds for it to become available
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await this.isAvailable()) return true;
    }
    return false;
  }

  /** Pull a model if not already present. Streams progress to stderr. */
  async ensureModel(name: string): Promise<boolean> {
    // Cloud models are served on demand — there is no local pull, and a wrong
    // model name surfaces at generate time. Skip the has-model/pull dance when
    // talking to a cloud host so the translation proceeds straight to generate.
    if (this.cloud) return true;
    if (await this.hasModel(name)) return true;

    process.stderr.write(`Pulling ${name} (may be several GB)...\n`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PULL_TIMEOUT_MS);
    timer.unref?.();
    try {

      const res = await fetch(`${this.baseUrl}/api/pull`, {
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ name, stream: true }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        process.stderr.write(`Pull failed: ${text}\n`);
        return false;
      }

      // Stream NDJSON progress lines from Ollama
      const reader = res.body?.getReader();
      if (!reader) {
        process.stderr.write(`Pull failed: no response body\n`);
        return false;
      }

      const decoder = new TextDecoder();
      let lastPct = -1;
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        // Process complete lines
        let nlIdx: number;
        while ((nlIdx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { status?: string; completed?: number; total?: number };
            if (msg.total && msg.completed) {
              const pct = Math.floor((msg.completed / msg.total) * 100);
              if (pct !== lastPct && pct % 10 === 0) {
                process.stderr.write(`  ${msg.status ?? "downloading"}: ${pct}%\n`);
                lastPct = pct;
              }
            } else if (msg.status && msg.status !== "pulling") {
              process.stderr.write(`  ${msg.status}\n`);
            }
          } catch { /* skip malformed lines */ }
        }
      }

      process.stderr.write(`${name} ready.\n`);
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        process.stderr.write(`Pull timed out after ${PULL_TIMEOUT_MS / 1000}s. Try: ollama pull ${name}\n`);
        return false;
      }
      process.stderr.write(
        `Pull error: ${err instanceof Error ? err.message : String(err)}\n`
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
