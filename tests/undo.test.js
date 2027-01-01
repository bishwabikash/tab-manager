const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, waitFor, sleep } = require('./helpers');

let h;
beforeEach(async () => { h = await launch(); });
afterEach(async () => {
    assert.deepEqual(h.swErrors, [], 'service worker logged errors');
    await h.close();
});

const send = (popup, action, data = {}) =>
    popup.evaluate(({ action, data }) => chrome.runtime.sendMessage({ action, ...data }), { action, data });

const openTabs = (specs, windowId) => h.sw.evaluate(async ({ specs, windowId }) => {
    const ids = [];
    for (const { url, pinned } of specs) ids.push((await chrome.tabs.create({ url, pinned: !!pinned, active: false, windowId })).id);
    return ids;
}, { specs, windowId });

const loaded = () => waitFor(async () => (await h.tabs()).every(t => t.status === 'complete'), { message: 'tabs loaded' });

const makeGroup = (tabIds, title, color = 'pink') => h.sw.evaluate(async ({ tabIds, title, color }) => {
    const id = await chrome.tabs.group({ tabIds });
    await chrome.tabGroups.update(id, { title, color });
    return id;
}, { tabIds, title, color });

/** Site tabs in order, as "title-of-group:path". Ignores blank and extension pages. */
const layout = (windowId) => h.sw.evaluate(async (windowId) => {
    const titles = new Map((await chrome.tabGroups.query({ windowId })).map(g => [g.id, `${g.title}/${g.color}`]));
    return (await chrome.tabs.query({ windowId })).filter(t => t.url.startsWith('http'))
        .map(t => `${t.pinned ? 'pinned' : titles.get(t.groupId) ?? '-'}:${new URL(t.url).pathname}`);
}, windowId);

async function mixedWindow() {
    const ids = await openTabs([
        { url: h.url('alpha.test', '/pin'), pinned: true },
        { url: h.url('alpha.test', '/a1') },
        { url: h.url('beta.test', '/b1') },
        { url: h.url('jira.test', '/p1') },
        { url: h.url('docs.test', '/p2') },
        { url: h.url('alpha.test', '/a2') },
        { url: h.url('beta.test', '/b2') },
        { url: h.url('gamma.test', '/c1') }
    ]);
    await loaded();
    await makeGroup([ids[3], ids[4]], 'Apollo');
    return ids;
}

test('undo after grouping restores every group, the tab order and turns auto-group off', async () => {
    const windowId = await h.windowId();
    await mixedWindow();
    const before = await layout(windowId);
    const popup = await h.open(h.extUrl('popup.html'));
    assert.equal(await popup.isHidden('#undoSection'), true);

    await popup.click('#groupAllBtn');
    await popup.waitForSelector('#undoSection:not([hidden])');
    assert.equal(await popup.textContent('#undoText'), 'Tabs grouped by site');
    assert.notDeepEqual(await layout(windowId), before);
    assert.equal((await h.getSettings()).autoGroup, true);

    await popup.click('#undoBtn');
    await popup.waitForSelector('#undoSection', { state: 'hidden' });
    assert.deepEqual(await layout(windowId), before);
    assert.equal((await h.getSettings()).autoGroup, false);
    assert.equal(await popup.isChecked('#autoGroupToggle'), false);

    await sleep(1500);
    assert.deepEqual(await layout(windowId), before, 'nothing regroups afterwards');
});

test('undo after ungrouping brings back project groups with name and colour, and auto-group', async () => {
    const windowId = await h.windowId();
    await mixedWindow();
    await h.setSettings({ autoGroup: true });
    await h.groupWindow(windowId);
    await sleep(600);
    const before = await layout(windowId);
    assert.ok(before.includes('Apollo/pink:/p1'));

    const popup = await h.open(h.extUrl('popup.html'));
    await popup.click('#ungroupAllBtn');
    await popup.waitForSelector('#undoSection:not([hidden])');
    assert.deepEqual((await h.groups(windowId)), []);

    await popup.click('#undoBtn');
    await popup.waitForSelector('#undoSection', { state: 'hidden' });
    assert.deepEqual(await layout(windowId), before);
    assert.equal((await h.getSettings()).autoGroup, true);
});

test('undo copes with tabs closed and opened since, and leaves the new ones alone', async () => {
    const windowId = await h.windowId();
    const ids = await mixedWindow();
    const popup = await h.open(h.extUrl('popup.html'));
    await send(popup, 'groupTabs', { windowId });
    await h.sw.evaluate(id => chrome.tabs.remove(id), ids[1]);
    await openTabs([{ url: h.url('new.test', '/new') }]);
    await loaded();

    assert.equal((await send(popup, 'undo')).success, true);
    assert.deepEqual(await layout(windowId),
        ['pinned:/pin', '-:/b1', 'Apollo/pink:/p1', 'Apollo/pink:/p2', '-:/a2', '-:/b2', '-:/c1', '-:/new']);
});

test('undo restores the order of tabs inside a group', async () => {
    const windowId = await h.windowId();
    const ids = await mixedWindow();
    const before = await layout(windowId);
    const popup = await h.open(h.extUrl('popup.html'));
    await send(popup, 'ungroupTabs', { windowId });
    await h.sw.evaluate(async ([p1, p2]) => chrome.tabs.move(p2, { index: (await chrome.tabs.get(p1)).index }), [ids[3], ids[4]]);
    assert.notDeepEqual((await layout(windowId)).map(t => t.split(':')[1]), before.map(t => t.split(':')[1]));
    await send(popup, 'undo');
    assert.deepEqual(await layout(windowId), before);
});

test('grouping every window can be undone in every window', async () => {
    const first = await h.windowId();
    await openTabs(['/a', '/b'].map(p => ({ url: h.url('alpha.test', p) })));
    const second = await h.sw.evaluate(async url => (await chrome.windows.create({ url })).id, h.url('beta.test', '/c'));
    await openTabs([{ url: h.url('beta.test', '/d') }], second);
    await loaded();
    const popup = await h.open(h.extUrl('popup.html'));
    await send(popup, 'groupAllWindows');
    assert.deepEqual([(await h.groups(first)).length, (await h.groups(second)).length], [1, 1]);
    await send(popup, 'undo');
    assert.deepEqual([(await h.groups(first)).length, (await h.groups(second)).length], [0, 0]);
    assert.equal((await h.tabs(first)).filter(t => t.url.includes('alpha')).length, 2);
});

test('closed duplicates come back in place and in their group, even with auto-close on', async () => {
    const windowId = await h.windowId();
    const url = h.url('alpha.test', '/dup');
    const ids = await openTabs([{ url }, { url: h.url('beta.test', '/mid') }, { url }, { url }]);
    await loaded();
    await makeGroup([ids[2], ids[1]], 'Apollo');
    await sleep(300);
    const before = await layout(windowId);

    const popup = await h.open(h.extUrl('popup.html'));
    await popup.click('#findDuplicatesBtn');
    await popup.click('#closeDuplicatesBtn');
    await popup.waitForSelector('#undoSection:not([hidden])');
    assert.equal(await popup.textContent('#undoText'), 'Closed 2 duplicates');
    await h.setSettings({ autoCloseDuplicates: true });

    await popup.click('#undoBtn');
    await popup.waitForSelector('#undoSection', { state: 'hidden' });
    await loaded();
    await sleep(500);
    assert.deepEqual(await layout(windowId), before);
});

test('undo is offered only when something changed, only once, and expires', async () => {
    const windowId = await h.windowId();
    await openTabs([{ url: h.url('alpha.test', '/only') }]);
    await loaded();
    const popup = await h.open(h.extUrl('popup.html'));
    await send(popup, 'groupTabs', { windowId });
    assert.equal((await send(popup, 'getUndo')).label, undefined, 'one tab makes no group');

    await openTabs([{ url: h.url('alpha.test', '/second') }]);
    await loaded();
    await send(popup, 'groupTabs', { windowId });
    assert.equal((await send(popup, 'getUndo')).label, 'Tabs grouped by site');
    await send(popup, 'undo');
    assert.equal((await send(popup, 'undo')).success, false);

    await send(popup, 'groupTabs', { windowId });
    await h.sw.evaluate(async () => {
        const { undo } = await chrome.storage.session.get('undo');
        await chrome.storage.session.set({ undo: { ...undo, at: Date.now() - 11 * 60 * 1000 } });
    });
    assert.equal((await send(popup, 'getUndo')).label, undefined);
});

test('undo skips a window closed since, without errors', async () => {
    const url = h.url('alpha.test', '/dup');
    const popup = await h.open(h.extUrl('popup.html'));
    const other = await h.sw.evaluate(async url => (await chrome.windows.create({ url: [url, url] })).id, url);
    await loaded();
    const [, extra] = (await h.tabs(other)).map(t => t.id);
    await send(popup, 'closeDuplicates', { tabIds: [extra] });
    await h.sw.evaluate(id => chrome.windows.remove(id), other);
    assert.equal((await send(popup, 'undo')).success, true);
});

test('search finds tabs in other windows and opens them there', async () => {
    const main = await h.windowId();
    await openTabs([{ url: h.url('alpha.test', '/here', 'Budget here') }]);
    const other = await h.sw.evaluate(async url => (await chrome.windows.create({ url, focused: false })).id,
        h.url('beta.test', '/there', 'Budget there'));
    await openTabs([{ url: h.url('gamma.test', '/x', 'Unrelated') }], other);
    await loaded();
    await h.sw.evaluate(id => chrome.windows.update(id, { focused: true }), main);

    const popup = await h.open(h.extUrl('popup.html'));
    await popup.waitForSelector('.domain-group');
    assert.equal(await popup.locator('.tab-item').count(), 1, 'other windows stay out of the normal list');
    assert.equal(await popup.getAttribute('#searchInput', 'placeholder'), 'Search tabs in all windows...');

    await popup.fill('#searchInput', 'budget');
    assert.deepEqual(await popup.locator('.tab-title').allTextContents(), ['Budget here', 'Budget there']);
    assert.equal(await popup.locator('.other-windows-heading').count(), 1);

    await popup.evaluate(() => { document.getElementById('undoSection').hidden = false; });
    assert.equal(await popup.isVisible('#undoSection'), false, 'banners make room for results');

    await popup.fill('#searchInput', 'there');
    const closed = popup.waitForEvent('close');
    await popup.click('.tab-item').catch(() => { });
    await closed;
    await waitFor(() => h.sw.evaluate(async id => {
        const win = await chrome.windows.get(id, { populate: true });
        return win.focused && win.tabs.find(t => t.active).title === 'Budget there';
    }, other), { message: 'other window focused on the tab' });
});

test('new users see what grouping would do; using or dismissing it hides it for good', async () => {
    const windowId = await h.windowId();
    await openTabs(['/1', '/2', '/3'].map(p => ({ url: h.url('alpha.test', p) }))
        .concat(['/4', '/5'].map(p => ({ url: h.url('beta.test', p) })), { url: h.url('gamma.test', '/6') }));
    await loaded();

    let popup = await h.open(h.extUrl('popup.html'));
    await popup.waitForSelector('#previewSection:not([hidden])');
    assert.equal(await popup.textContent('#previewText'), 'Sort 5 tabs into 2 groups?');
    assert.deepEqual(await h.groups(windowId), [], 'previewing changes nothing');

    await popup.click('#previewGroupBtn');
    await popup.waitForSelector('#undoSection:not([hidden])');
    assert.deepEqual(await h.groupedTitles(windowId), ['Alpha', 'Beta']);
    await popup.click('#undoBtn');
    await popup.waitForSelector('#undoSection', { state: 'hidden' });
    await popup.close();

    popup = await h.open(h.extUrl('popup.html'));
    await popup.waitForSelector('.domain-group');
    await sleep(400);
    assert.equal(await popup.isHidden('#previewSection'), true);

    await h.sw.evaluate(() => chrome.storage.local.remove('groupPreviewDone'));
    await popup.reload();
    await popup.click('#previewDismissBtn');
    await popup.reload();
    await popup.waitForSelector('.domain-group');
    await sleep(400);
    assert.equal(await popup.isHidden('#previewSection'), true);
});

test('the guide shows the preview and updates it with the single-tab setting', async () => {
    await openTabs(['/1', '/2'].map(p => ({ url: h.url('alpha.test', p) })).concat({ url: h.url('beta.test', '/3') }));
    await loaded();
    const guide = await h.open(h.extUrl('welcome.html'));
    const preview = () => guide.textContent('#groupPreview');
    await waitFor(async () => (await preview()) === 'Right now that would sort 2 tabs into 1 group.', { message: 'preview' });
    await guide.locator('#groupSingleTabs').evaluate(el => el.click());
    await waitFor(async () => (await preview()) === 'Right now that would sort 3 tabs into 2 groups.', { message: 'updated preview' });
    await guide.click('#enableAutoGroup');
    assert.equal(await preview(), '');
});
