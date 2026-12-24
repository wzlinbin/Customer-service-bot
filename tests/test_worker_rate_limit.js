"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { transformSync } = require("esbuild");
const { Miniflare, FormData, Response, convertV4MiniflareOptions } = require("miniflare");

const root = path.join(__dirname, "..");
const config = JSON.parse(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));
const worker = transformSync(fs.readFileSync(path.join(root, config.main), "utf8"), {
    loader: "ts",
}).code;

async function setup(t) {
    const calls = [];
    const mf = new Miniflare(convertV4MiniflareOptions({
        modules: true,
        script: worker,
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
        cf: false,
        d1Databases: ["DB"],
        bindings: {
            ...config.vars,
            CHAT_BURST_MAX_MESSAGES: "3",
            CHAT_BURST_WINDOW_SECONDS: "10",
            CHAT_RATE_LIMIT_MAX_MESSAGES: "10",
            CHAT_RATE_LIMIT_WINDOW_SECONDS: "60",
            CHAT_API_KEY: "test-key",
            TG_ADMIN_ID: "1",
            TG_BOT_TOKEN: "test-token",
            TELEGRAM_WEBHOOK_SECRET: "test-secret",
        },
        outboundService(request) {
            calls.push(new URL(request.url).pathname.split("/").pop());
            return Response.json({ ok: true, result: { url: config.vars.TELEGRAM_WEBHOOK_URL } });
        },
    }));
    t.after(() => mf.dispose());
    const db = await mf.getD1Database("DB");
    const dir = path.join(root, "migrations");
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
        const sql = fs.readFileSync(path.join(dir, name), "utf8");
        for (const statement of sql.split(";").filter(s => s.trim())) {
            await db.prepare(statement).run();
        }
    }

    async function send(session_id, ip, upload = false) {
        const headers = { "X-API-Key": "test-key" };
        if (ip) headers["X-Chat-Client-IP"] = ip;
        let body;
        if (upload) {
            body = new FormData();
            body.set("session_id", session_id);
            body.set("file", new Blob(["test"], { type: "image/png" }), "test.png");
        } else {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify({ session_id, content: "hello" });
        }
        const response = await mf.dispatchFetch(
            "https://test.local/api/chat/" + (upload ? "upload" : "send"),
            { method: "POST", headers, body },
        );
        await response.text();
        return response.status;
    }
    return { db, send, calls };
}

test("concurrent sends with rotating IDs share one IP quota", async t => {
    const { db, send, calls } = await setup(t);
    const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => send("u_seq" + i, "192.0.2.1")),
    );
    assert.equal(results.filter(status => status === 200).length, 3);
    assert.equal(results.filter(status => status === 429).length, 17);
    assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM chat_msgs").first("n"), 3);
    assert.equal(await send("u_after", "192.0.2.1", true), 429);
    assert.equal(calls.filter(method => method === "sendMessage").length, 3);
    assert.ok(!calls.includes("sendPhoto"));
    assert.equal(await send("u_other", "192.0.2.2"), 200);
});

test("one session shares its quota across IPs, text and images", async t => {
    const { db, send } = await setup(t);
    await db.prepare("INSERT INTO chat_msgs (session_id, direction, content) VALUES ('u_1', 'out', 'reply')").run();
    assert.equal(await send("u_1", "192.0.2.1"), 200);
    assert.equal(await send("u_1", "192.0.2.2", true), 200);
    assert.equal(await send("u_1", "2001:db8::3"), 200);
    assert.equal(await send("u_1", "192.0.2.4"), 429);
    await db.prepare("UPDATE chat_msgs SET created_at = datetime('now', '-15 seconds')").run();
    assert.equal(await send("u_1", "192.0.2.4"), 200);
});

test("longer window still applies after bursts expire, including legacy proxies", async t => {
    const { db, send } = await setup(t);
    for (let i = 0; i < 10; i++) {
        assert.equal(await send("u_" + i), 200);
        await db.prepare("UPDATE chat_msgs SET created_at = datetime('now', '-20 seconds')").run();
    }
    assert.equal(await send("u_new", "invalid-ip"), 429);
    await db.prepare("UPDATE chat_msgs SET created_at = datetime('now', '-65 seconds')").run();
    assert.equal(await send("u_new"), 200);
});
