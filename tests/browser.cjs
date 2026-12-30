const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');

async function run(browser, baseline) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, timezoneId: 'Asia/Shanghai' });
    page.setDefaultTimeout(3000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().isNavigationRequest()
        ? route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' })
        : route.abort());
    await page.goto('https://music.163.com/#/playlist?id=42');
    await page.evaluate(() => {
        window.calls = [];
        window.titleText = '示例歌单';
        window.GM_setClipboard = value => { window.copied = value; };
        window.GM_xmlhttpRequest = options => {
            const { pathname } = new URL(options.url);
            calls.push(pathname);
            let response;
            if (window.legacy) {
                response = pathname.endsWith('/playlist/detail')
                    ? { result: { tracks: [{ id: 9, name: '内嵌歌曲', createTime: 1700000000 }] } }
                    : { code: 200 };
            } else if (pathname.endsWith('/playlist/detail')) {
                const trackIds = Array.from({ length: 405 }, (_, index) => ({
                    id: index === 3 ? 1 : index + 1,
                    at: 1700000000 + 60 * index,
                }));
                response = { playlist: { id: 42, name: titleText, trackIds, specialType: 5 } };
            } else if (pathname.endsWith('/song/detail')) {
                const ids = JSON.parse(new URLSearchParams(options.data).get('c'));
                response = { songs: ids.reverse().map(({ id }) => ({
                    id, name: '歌曲 ' + id, ar: [{ name: '歌手' }], al: { name: '专辑' },
                    dt: 123456, publishTime: 1600000000000,
                })) };
            } else {
                response = { hotComments: [{ user: { nickname: '甲' }, likedCount: 2, content: '好听\n推荐' }] };
            }
            if (window.pause) return { abort() {} };
            if (window.failOnce && pathname.endsWith('_5')) {
                response = { code: 429 };
                window.failOnce = false;
            }
            const timer = setTimeout(() => options.onload({ status: 200, response }), 10);
            return { abort() { clearTimeout(timer); options.onabort(); } };
        };
    });
    await page.addScriptTag({ path: baseline || path.join(__dirname, '..', 'netease-music-analyzer.user.js') });
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const read = async () => {
        await click('读取当前歌单');
        await page.locator('.nma-status').filter({ hasText: '已读取 405' }).waitFor();
    };
    const select = async range => {
        await page.fill('#nma-range', range);
        await click('应用');
    };
    const generate = async () => {
        await click('生成 Prompt');
        await page.locator('.nma-status').filter({ hasText: '已生成' }).waitFor();
        return page.inputValue('#nma-output');
    };
    const comments = page.locator('.nma-option input');
    const wrap = page.locator('.nma-table-wrap');
    const rows = page.locator('tbody tr:not(.nma-spacer-row)');
    const scrollDown = async () => {
        await wrap.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await rows.filter({ hasText: '歌曲 405' }).waitFor();
    };

    await page.click('#nma-launcher');
    await read();
    assert.ok(await rows.count() < 60);
    await select('2,1');
    await comments.uncheck();
    const plain = await generate();
    assert.ok(plain.includes('歌单原序号：1\n歌名：歌曲 1') && !plain.includes('<comments>'));
    await comments.check();
    const annotated = await generate();
    assert.ok(annotated.includes('1. 甲（2赞）：好听 推荐'));
    if (baseline) {
        await page.close();
        return { plain, annotated };
    }
    await click('复制结果');
    assert.equal(await page.evaluate(() => window.copied), annotated);
    await click('清空选择');
    await comments.uncheck();
    const downloading = page.waitForEvent('download');
    await click('下载 TXT');
    const download = await downloading;
    assert.equal(fs.readFileSync(await download.path(), 'utf8'), annotated);
    const filename = download.suggestedFilename();
    await scrollDown();
    await page.fill('#nma-search', '歌曲 202');
    await rows.filter({ hasText: '歌曲 202' }).waitFor();
    const filtered = await rows.count();
    await page.fill('#nma-search', '');
    await scrollDown();
    await page.keyboard.press('Escape');
    await page.click('#nma-launcher');
    const reopened = await rows.first().evaluate(el => {
        const box = el.closest('.nma-table-wrap').getBoundingClientRect();
        return el.getBoundingClientRect().top < box.bottom;
    });
    assert.match(filename, /^示例歌单-2首-含评论-prompt-/);
    assert.equal(filtered, 1);
    assert.ok(reopened);
    const selected = page.locator('.nma-stats strong').last();
    await rows.nth(0).click();
    await rows.nth(2).click({ modifiers: ['Shift'] });
    await rows.nth(1).click({ modifiers: ['Control'] });
    assert.equal(await selected.innerText(), '2');
    await click('清空选择');

    // Start on the first row, then move past the virtual window before releasing.
    const box = await rows.first().boundingBox();
    await page.mouse.move(box.x + 150, box.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + 170, box.y + 40);
    await wrap.evaluate(el => { el.scrollTop = 38 * 60; });
    await rows.filter({ has: page.getByText('歌曲 62', { exact: true }) }).waitFor();
    await page.mouse.up();
    assert.equal(await selected.innerText(), '62');

    await page.evaluate(() => { window.titleText = 'A$&{count}'; });
    await read();
    await select('1,3,4,5');
    await comments.check();
    await page.evaluate(() => { window.failOnce = true; });
    await click('生成 Prompt');
    await page.locator('.nma-status').filter({ hasText: '1 首评论获取失败' }).waitFor();
    assert.ok((await page.inputValue('#nma-output')).includes('获取失败：接口错误 429'));
    const special = await generate();
    const requests = await page.evaluate(() => calls.filter(url => url.includes('/comments/')));
    assert.equal(requests.filter(path => path.endsWith('_5')).length, 2);
    assert.equal(requests.filter(path => path.endsWith('_1')).length, 1);
    assert.equal(requests.filter(path => path.endsWith('_3')).length, 1);
    assert.ok(!special.includes('获取失败'));
    assert.ok(special.includes('《A$&{count}》') && special.includes('歌单原序号：4'));
    await page.fill('#nma-random-count', '2.8');
    await click('从全部随机');
    assert.equal(await selected.innerText(), '2');
    await rows.nth(8).click({ modifiers: ['Shift'] });
    assert.equal(await selected.innerText(), '1');
    await page.fill('#nma-search', '歌曲 50');
    await click('从筛选随机');
    assert.equal(await selected.innerText(), '1');

    await select('10-99');
    await page.fill('#nma-comment-concurrency', '2');
    await page.evaluate(() => { window.pause = true; });
    const start = await page.evaluate(() => calls.length);
    await click('生成 Prompt');
    await click('取消');
    assert.equal(await page.evaluate(() => calls.length), start + 2);
    const before = await page.evaluate(() => calls.length);
    await click('读取当前歌单');
    await click('取消');
    assert.equal(await page.evaluate(() => calls.length), before + 1);
    assert.equal(await page.inputValue('#nma-output'), special);

    await page.evaluate(() => { window.pause = false; window.legacy = true; });
    await page.fill('#nma-search', '');
    await click('读取当前歌单');
    await rows.filter({ hasText: '内嵌歌曲' }).waitFor();
    await select('1');
    await comments.uncheck();
    const legacy = await generate();
    assert.ok(legacy.includes('歌名：内嵌歌曲'));
    assert.ok(legacy.includes('加入歌单时间：2023-11-15 06:13'));
    assert.deepEqual(errors, []);
    return { plain, annotated };
}

(async () => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const expected = process.argv[2] && await run(browser, process.argv[2]);
        const actual = await run(browser);
        if (expected) {
            assert.deepEqual(actual, expected);
            console.log('Both Prompt samples match the baseline byte for byte');
        }
        console.log('Browser checks passed');
    } finally {
        await browser.close();
    }
})();
