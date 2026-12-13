import { test, expect, userId, cloudData } from './helpers/cloud.mjs';

const food = { id: 'remote', name: '音声登録の牛乳', category: 'eggs-dairy', kind: 'use-by', deadline: '2027-01-20',
  quantity: 2, unit: 'bottle', place: 'chilled', status: 'active', lowStock: false };
const row = (revision, items = []) => ({ user_id: userId, data: { version: 4, items, templates: [], shopping: [] },
  revision, write_id: 'remote-' + revision, previous: null });
const isRead = request => request.method() === 'GET' && request.url().includes('/rest/v1/user_data');
const heading = page => page.getByRole('heading', { name: food.name, exact: true });

async function open(page, items = []) {
  await page.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.clock.install();
  page.cloud.row = row(1, items);
  const reads = [];
  page.on('request', request => { if (isRead(request)) reads.push(request); });
  await page.goto('/');
  await cloudData(page);
  expect(reads).toHaveLength(1);
  return reads;
}
async function resume(page) {
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await page.clock.runFor(300);
}
async function manual(page) {
  await page.getByRole('button', { name: 'アカウント', exact: true }).click();
  await page.getByRole('menuitem', { name: '再取得', exact: true }).click();
}

test('復帰時の連続イベントを1回にまとめ、新着を反映しても定期取得しない', async ({ page }) => {
  const reads = await open(page);
  page.cloud.row = row(2, [food]);
  await resume(page);
  await expect(heading(page)).toBeVisible();
  await page.clock.fastForward(60_000);
  expect(reads).toHaveLength(2);
  expect(page.cloud.writes).toBe(0);
  await expect(page.getByText(/クラウドを再取得しました/)).toHaveCount(0);
  await page.locator('.food-row summary').click();
  await page.getByLabel(food.name + 'の残りわずか').click();
  await expect.poll(() => page.cloud.row.revision).toBe(3);
  await expect(page.getByLabel(food.name + 'の残りわずか')).toBeChecked();
  expect(page.cloud.row.data.items[0].lowStock).toBe(true);
});

test('食品入力・在庫追加の途中は自動取得せず、確定前の内容を残す', async ({ page }) => {
  const reads = await open(page, [food]);
  page.cloud.row = row(2);
  await page.getByRole('button', { name: '食品を登録', exact: true }).last().click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel(/食品名/).fill('入力中の納豆');
  await resume(page);
  await expect(editor.getByLabel(/食品名/)).toHaveValue('入力中の納豆');
  await editor.getByRole('button', { name: 'キャンセル' }).click();
  await page.locator('.food-row summary').click();
  await page.getByRole('button', { name: '在庫を追加', exact: true }).click();
  const quantity = page.getByRole('form', { name: /の在庫を追加/ }).getByLabel('数量');
  await quantity.fill('7');
  await resume(page);
  await expect(quantity).toHaveValue('7');
  expect(reads).toHaveLength(1);
  expect(page.cloud.writes).toBe(0);
});

test('保存中と競合後は自動取得せず、競合の解除には手動で再取得が必要', async ({ page }) => {
  const reads = await open(page, [food]);
  await page.locator('.food-row summary').click();
  let release;
  page.cloud.wait = new Promise(resolve => { release = resolve; });
  page.cloud.row = row(2);
  await page.getByLabel(food.name + 'の残りわずか').click();
  await expect(page.locator('.page')).toHaveAttribute('data-saving', 'true');
  await resume(page);
  release();
  await expect(page.getByRole('alert')).toContainText('別の端末');
  await resume(page);
  await expect(page.getByRole('alert')).toContainText('別の端末');
  expect(reads).toHaveLength(1);
  await manual(page);
  await expect(heading(page)).toHaveCount(0);
  expect(reads).toHaveLength(2);
});

test('取得中に食品の入力が始まった場合は、表示にも次の保存基準にも採用しない', async ({ page }) => {
  const reads = await open(page);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route('**/rest/v1/user_data*', async route => { await wait; await route.fallback(); }, { times: 1 });
  page.cloud.row = row(2, [food]);
  await resume(page);
  await expect.poll(() => reads.length).toBe(2);
  await page.getByRole('button', { name: '食品を登録', exact: true }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/食品名/).fill('下書き');
  await dialog.getByLabel(/期限の日付/).fill('20270131');
  const received = page.waitForResponse(response => isRead(response.request()));
  release();
  await (await received).finished();
  await dialog.getByRole('button', { name: '登録する', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('別の端末');
  await expect(dialog.getByLabel(/食品名/)).toHaveValue('下書き');
  expect(page.cloud.writes).toBe(0);
});

test('復帰時の通信障害では編集を止めない。次のフォーカスで再取得する', async ({ page }) => {
  const reads = await open(page);
  page.cloud.offline = true;
  const failed = page.waitForEvent('requestfailed', isRead);
  await resume(page);
  await failed;
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '食品を登録', exact: true }).last()).toBeEnabled();
  page.cloud.offline = false;
  page.cloud.row = row(2, [food]);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(heading(page)).toBeVisible();
  expect(reads).toHaveLength(3);
});

test('非表示中は取得せず、復帰時の応答を待たずにログアウトしても旧在庫は表示しない', async ({ page }) => {
  const reads = await open(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  });
  await resume(page);
  expect(reads).toHaveLength(1);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route('**/rest/v1/user_data*', async route => {
    await wait;
    await route.fulfill({ json: [row(2, [food])] });
  }, { times: 1 });
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => reads.length).toBe(2);
  await page.getByRole('button', { name: 'アカウント', exact: true }).click();
  await page.getByRole('menuitem', { name: 'ログアウト' }).click();
  await expect(page.getByRole('button', {name: 'アカウント', exact: true})).toHaveAttribute('title', 'この端末に保存中');
  release();
  await resume(page);
  await expect(heading(page)).toHaveCount(0);
  expect(reads).toHaveLength(2);
});
