"use strict";
// 网络稳定性修复 — LearnHarness 本地插件（backend）
//
// 作用：模型请求走 Node 内置 fetch/undici，默认连接超时只有 10s。网络到
// opencode.ai 偶发慢连接时会直接报 UND_ERR_CONNECT_TIMEOUT。本插件在服务端
// 进程内替换全局 undici dispatcher（连接超时 30s，响应头/正文超时 10 分钟），
// 并包裹 globalThis.fetch：在尚未收到响应前遇到连接类错误自动重试。
//
// 不修改 LearnHarness.app 本体，停用/删除插件并重启即可恢复。

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function envPositiveInt(name, fallback) {
	const parsed = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const CONNECT_TIMEOUT_MS = envPositiveInt("LH_NET_CONNECT_TIMEOUT_MS", 30000);
const HEADERS_TIMEOUT_MS = envPositiveInt("LH_NET_HEADERS_TIMEOUT_MS", 10 * 60 * 1000);
const BODY_TIMEOUT_MS = envPositiveInt("LH_NET_BODY_TIMEOUT_MS", 10 * 60 * 1000);
const MAX_ATTEMPTS = envPositiveInt("LH_NET_MAX_ATTEMPTS", 4);
const RETRY_BASE_MS = envPositiveInt("LH_NET_RETRY_BASE_MS", 300);
const RETRY_MAX_DELAY_MS = envPositiveInt("LH_NET_RETRY_MAX_DELAY_MS", 2000);

const RETRYABLE_CODES = new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
	"ETIMEDOUT",
	"ECONNRESET",
	"ECONNREFUSED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
]);

const STATE_KEY = Symbol.for("learnharness.networkResiliencePatch");

function patchesDir() {
	return path.join(os.homedir(), "Library", "Application Support", "LearnHarness", "patches");
}

function log(message) {
	try {
		fs.mkdirSync(patchesDir(), { recursive: true });
		fs.appendFileSync(path.join(patchesDir(), "lh-net-fix.log"), `[${new Date().toISOString()}] ${message}\n`);
	} catch {
		// Logging must never break the patch.
	}
}

function collectErrorCodes(err) {
	const codes = [];
	const queue = [err];
	const seen = new Set();
	while (queue.length) {
		const item = queue.pop();
		if (!item || typeof item !== "object" || seen.has(item)) continue;
		seen.add(item);
		if (typeof item.code === "string") codes.push(item.code);
		if (Array.isArray(item.errors)) queue.push(...item.errors);
		if (item.cause) queue.push(item.cause);
	}
	return codes;
}

const getSignal = (input, init) => {
	if (init && init.signal) return init.signal;
	if (typeof Request !== "undefined" && input instanceof Request) return input.signal;
	return undefined;
};

const wait = (ms, signal) =>
	new Promise((resolve, reject) => {
		if (signal && signal.aborted) {
			reject(signal.reason || new DOMException("This operation was aborted", "AbortError"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason || new DOMException("This operation was aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
	});

function loadUndici() {
	const localUndici = path.join(patchesDir(), "undici");
	if (fs.existsSync(localUndici)) return require(localUndici);
	return require("undici");
}

function installDispatcher(state) {
	if (state.dispatcher) return;
	try {
		const undici = loadUndici();
		const previous = typeof undici.getGlobalDispatcher === "function" ? undici.getGlobalDispatcher() : undefined;
		const agent = new undici.Agent({
			connect: { timeout: CONNECT_TIMEOUT_MS },
			headersTimeout: HEADERS_TIMEOUT_MS,
			bodyTimeout: BODY_TIMEOUT_MS,
			keepAliveTimeout: 30000,
			keepAliveMaxTimeout: 120000,
		});
		undici.setGlobalDispatcher(agent);
		state.dispatcher = agent;
		state.previousDispatcher = previous;
		state.undici = undici;
		log(
			`dispatcher installed (connect timeout ${CONNECT_TIMEOUT_MS}ms, headers/body timeout ${HEADERS_TIMEOUT_MS}ms, fetch attempts ${MAX_ATTEMPTS}, retry base ${RETRY_BASE_MS}ms)`,
		);
	} catch (err) {
		log(`dispatcher install failed: ${err && err.stack ? err.stack : err}`);
	}
}

function uninstallDispatcher(state) {
	if (!state.dispatcher || !state.undici) return;
	try {
		if (state.previousDispatcher) state.undici.setGlobalDispatcher(state.previousDispatcher);
	} catch (err) {
		log(`dispatcher restore failed: ${err && err.message ? err.message : err}`);
	}
	state.dispatcher = null;
	state.previousDispatcher = undefined;
	state.undici = undefined;
}

function installFetchWrapper(state, context) {
	const currentFetch = globalThis.fetch;
	if (typeof currentFetch !== "function") {
		log("global fetch missing; retry wrapper not installed");
		return;
	}
	if (currentFetch[STATE_KEY]) {
		log("retry wrapper already installed; activation skipped");
		return;
	}

	const originalFetch = currentFetch;
	const resilientFetch = async (input, init) => {
		let lastError;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			const signal = getSignal(input, init);
			if (signal && signal.aborted) {
				throw lastError || signal.reason || new DOMException("This operation was aborted", "AbortError");
			}
			let attemptInput = input;
			if (typeof Request !== "undefined" && input instanceof Request && input.body !== null && !input.bodyUsed) {
				try {
					attemptInput = input.clone();
				} catch {
					attemptInput = input;
				}
			}
			try {
				return await originalFetch(attemptInput, init);
			} catch (err) {
				lastError = err;
				const codes = collectErrorCodes(err);
				const retryable = codes.some((code) => RETRYABLE_CODES.has(code));
				if (attempt >= MAX_ATTEMPTS || !retryable || (signal && signal.aborted)) {
					if (attempt > 1) {
						log(`fetch failed after ${attempt} attempts (${codes.join(",") || err.message})`);
					}
					throw err;
				}
				const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
				log(
					`retrying fetch after attempt ${attempt}/${MAX_ATTEMPTS} failed (${codes.join(",") || err.message}); waiting ${delay}ms`,
				);
				await wait(delay, signal);
			}
		}
		throw lastError;
	};
	resilientFetch[STATE_KEY] = true;

	Object.defineProperty(globalThis, "fetch", {
		value: resilientFetch,
		writable: true,
		configurable: true,
		enumerable: false,
	});
	state.originalFetch = originalFetch;

	if (context && typeof context.cleanup === "function") {
		context.cleanup(() => {
			if (globalThis.fetch === resilientFetch) {
				globalThis.fetch = originalFetch;
				log("retry wrapper removed");
			}
		});
	}

	log(`retry wrapper installed; activation complete for plugin ${context && context.manifest ? context.manifest.id : "lh-net-fix"}`);

	// Self-test in the background: proves fetch works inside the server process.
	originalFetch("https://opencode.ai/")
		.then((response) => {
			log(`self-test fetch opencode.ai: HTTP ${response.status}`);
			if (response.body && typeof response.body.cancel === "function") response.body.cancel().catch(() => {});
		})
		.catch((err) => {
			const codes = collectErrorCodes(err);
			log(`self-test fetch opencode.ai failed: ${codes.join(",") || err.message}`);
		});
}

exports.activate = function activate(context) {
	const state = (globalThis[STATE_KEY] ||= {});
	installDispatcher(state);
	installFetchWrapper(state, context);

	if (context && typeof context.cleanup === "function") {
		context.cleanup(() => {
			if (state.dispatcher) uninstallDispatcher(state);
		});
	}
};

// Exported for tests only.
exports._internals = { collectErrorCodes, RETRYABLE_CODES, MAX_ATTEMPTS, RETRY_BASE_MS, RETRY_MAX_DELAY_MS };
