#!/usr/bin/env node
/*
 * Zero-dependency MCP stdio-to-HTTP bridge for DumbPad (/api/mcp).
 * Reads line-delimited JSON-RPC 2.0 messages from stdin, forwards them to
 * DUMBPAD_URL/api/mcp with Bearer DUMBPAD_AGENT_TOKEN, and writes responses.
 */

const readline = require('readline');

const baseUrl = String(process.env.DUMBPAD_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const token = String(process.env.DUMBPAD_AGENT_TOKEN || '').trim();
const endpoint = `${baseUrl}/api/mcp`;

const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
});

async function forwardLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;

    let parsedId = null;
    try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && obj.id !== undefined) {
            parsedId = obj.id;
        }
    } catch {
        // Let server return JSON-RPC -32600 / parse error
    }

    try {
        const headers = { 'Content-Type': 'application/json', Connection: 'close' };
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: trimmed
        });
        const text = await res.text();
        if (res.status === 202 || !text.trim()) return;
        process.stdout.write(`${text.trim()}\n`);
    } catch (err) {
        if (parsedId !== null) {
            const errorFrame = JSON.stringify({
                jsonrpc: '2.0',
                id: parsedId,
                error: {
                    code: -32000,
                    message: `Bridge transport error: ${err.message || String(err)}`
                }
            });
            process.stdout.write(`${errorFrame}\n`);
        }
    }
}

let chain = Promise.resolve();
rl.on('line', (line) => {
    chain = chain.then(() => forwardLine(line));
});

rl.on('close', () => {
    chain.finally(() => {
        process.exitCode = 0;
    });
});
