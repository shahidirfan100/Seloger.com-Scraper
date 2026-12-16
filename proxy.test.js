import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('invalid proxy stops the actor before direct navigation without logging credentials', (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'seloger-test-'));
    t.after(() => rmSync(storage, { recursive: true, force: true }));
    const store = join(storage, 'key_value_stores', 'default');
    mkdirSync(store, { recursive: true });
    const proxyConfiguration = { useApifyProxy: false, proxyUrls: ['http://user:test-secret@'] };
    writeFileSync(join(store, 'INPUT.json'), JSON.stringify({ proxyConfiguration }));
    const { status, stdout, stderr } = spawnSync(process.execPath, ['src/main.js'], {
        env: { ...process.env, APIFY_LOCAL_STORAGE_DIR: storage, CRAWLEE_STORAGE_DIR: storage },
        encoding: 'utf8',
        timeout: 15000,
    });
    assert.ok(status > 0);
    assert.match(stdout + stderr, /Proxy initialization failed/);
    assert.doesNotMatch(stdout + stderr, /test-secret|Starting SeLoger collection/);
});
