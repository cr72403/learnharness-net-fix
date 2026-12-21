"use strict";
// 运行：ELECTRON_RUN_AS_NODE=1 /Applications/LearnHarness.app/Contents/MacOS/LearnHarness test/retry.test.cjs
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.LH_NET_RETRY_BASE_MS = "5";
process.env.LH_NET_MAX_ATTEMPTS = "3";

const plugin = require(path.join(__dirname, "..", "plugin", "backend.cjs"));

function connectTimeoutError() {
	const err = new TypeError("fetch failed");
	err.cause = { code: "UND_ERR_CONNECT_TIMEOUT", message: "Connect Timeout Error" };
	return err;
}

async function main() {
	const realFetch = globalThis.fetch;
	const calls = new Map();
	const mockFetch = async (input, init) => {
		const url = typeof input === "string" ? input : input.url;
		if (url === "https://opencode.ai/") {
			return { status: 200, ok: true, body: null };
		}
		const count = (calls.get(url) || 0) + 1;
		calls.set(url, count);

		if (url.endsWith("/retry")) {
			if (count <= 2) throw connectTimeoutError();
			return { status: 200, ok: true, body: null };
		}
		if (url.endsWith("/always-fail")) {
			throw connectTimeoutError();
		}
		if (url.endsWith("/fatal")) {
			const err = new TypeError("fetch failed");
			err.cause = { code: "ERR_INVALID_ARG_TYPE" };
			throw err;
		}
		return { status: 404, ok: false, body: null };
	};

	globalThis.fetch = mockFetch;
	const cleanups = [];
	plugin.activate({
		manifest: { id: "lh-net-fix-test" },
		cleanup(fn) {
			cleanups.push(fn);
		},
	});

	assert.notEqual(globalThis.fetch, mockFetch, "global fetch should be wrapped");
	assert.ok(cleanups.length >= 2, "cleanup callbacks should be registered");

	// 1) 连续两次连接超时后第三次成功
	const ok = await globalThis.fetch("https://example.test/retry");
	assert.equal(ok.status, 200);
	assert.equal(calls.get("https://example.test/retry"), 3);

	// 2) 一直超时：总共尝试 MAX_ATTEMPTS 次后抛出原始错误
	await assert.rejects(
		() => globalThis.fetch("https://example.test/always-fail"),
		(err) => err.cause && err.cause.code === "UND_ERR_CONNECT_TIMEOUT",
	);
	assert.equal(calls.get("https://example.test/always-fail"), 3);

	// 3) 非连接类错误不重试
	await assert.rejects(
		() => globalThis.fetch("https://example.test/fatal"),
		(err) => err.cause && err.cause.code === "ERR_INVALID_ARG_TYPE",
	);
	assert.equal(calls.get("https://example.test/fatal"), 1);

	// 4) 已取消的 signal 不再发起请求
	const controller = new AbortController();
	controller.abort(new Error("cancelled by test"));
	await assert.rejects(
		() => globalThis.fetch("https://example.test/retry", { signal: controller.signal }),
		/cancelled by test/,
	);
	assert.equal(calls.get("https://example.test/retry"), 3);

	// 5) 重复 activate 不会二次包裹
	const wrapped = globalThis.fetch;
	plugin.activate({ manifest: { id: "lh-net-fix-test" } });
	assert.equal(globalThis.fetch, wrapped, "second activate should be a no-op for fetch");

	// 6) cleanup 恢复原始 fetch
	for (const cleanup of cleanups.reverse()) cleanup();
	assert.equal(globalThis.fetch, mockFetch, "cleanup should restore original fetch");
	globalThis.fetch = realFetch;

	console.log("retry.test.cjs: all tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
