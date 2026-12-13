import { test as localTest } from '@playwright/test';
import { test, expect, cloudData } from './helpers/cloud.mjs';

const api = 'https://cloud.tabedoki.test/functions/v1/voice-registration/';
const site = 'https://voice-fixture.chatgpt.site';

test.beforeEach(async ({page}) => {
  await page.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, route => route.fulfill({ contentType: 'text/css', body: '' }));
});
const challenge = 'a'.repeat(64);
const code = 'c'.repeat(64);
const fragment = state => '#voice_challenge=' + challenge + '&state=' + state;

async function openMenu(page) {
  await page.getByRole('button', { name: 'アカウント', exact: true }).click();
}
async function openSettings(page) {
  await openMenu(page);
  await page.getByRole('menuitem', { name: 'ChatGPT連携' }).click();
  return page.getByRole('dialog', { name: 'ChatGPT連携' });
}
async function mockVoice(page, { connected = false, mismatch = false, offline = false } = {}) {
  const calls = [];
  const transfers = [];
  await page.route(site + '/**', async route => {
    const request = route.request();
    transfers.push(request.url());
    expect(request.headers().authorization).toBeUndefined();
    await route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title>' });
  });
  await page.route(api + '**', async route => {
    const request = route.request();
    const action = request.url().slice(api.length);
    const body = request.postDataJSON();
    expect(request.headers().authorization).toMatch(/^Bearer test\./);
    expect(request.headers().apikey).toBe('sb_publishable_test');
    expect(request.method()).toBe(action === 'connection' ? 'GET' : 'POST');
    calls.push({ action, body });
    if (offline) return route.fulfill({ status: 503, json: { error: { message: 'private response text' } } });
    if (action === 'connection') return route.fulfill({ json: { enabled: true, connected, connectedAt: null, expiresAt: null } });
    if (action === 'pairing/authorize') return route.fulfill({
      json: { code, state: mismatch ? 'wrong-state' : body.state, expiresAt: new Date(Date.now() + 300_000).toISOString() },
    });
    expect(action).toBe('connection/revoke');
    connected = false;
    await route.fulfill({ json: { revoked: true } });
  });
  return { calls, transfers };
}

localTest('端末内モードは連携ボタンも連携リクエストもない', async ({ page }) => {
  const calls = [];
  await page.route(api + '**', route => { calls.push(route.request().url()); return route.abort(); });
  await page.goto('/' + fragment('0'.repeat(64)));
  await openMenu(page);
  await expect(page.getByRole('menuitem', { name: 'ChatGPT連携' })).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('');
  expect(calls).toEqual([]);
});

for (const width of [320, 390, 1440]) {
  test('チャット連携は明示確認後に固定のSiteへだけ返す ' + width + 'px', async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 520 : 844 });
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    const { calls, transfers } = await mockVoice(page);
    await page.goto('/');
    await cloudData(page);
    expect(calls).toHaveLength(0);
    const dialog = await openSettings(page);
    await expect(dialog.getByText('test@example.com')).toBeVisible();
    await expect(dialog.getByText(/閲覧・編集・削除はできません/)).toBeVisible();
    await dialog.getByRole('button', { name: '連携を始める' }).click();
    await page.waitForURL(site + '/pairing/start#state=*');
    const state = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('state');
    expect(state).toMatch(/^[a-f0-9]{64}$/);
    await page.goto('/' + fragment(state));
    const allow = dialog.getByRole('button', { name: '食品の追加を許可する' });
    await expect(allow).toBeVisible();
    expect(new URL(page.url()).hash).toBe('');
    expect(calls.map(c => c.action)).toEqual(['connection', 'connection']);
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect((await allow.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await allow.focus();
    await page.screenshot({ path: info.outputPath('voice-permission-' + width + '.png') });
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(site + '/pairing/complete#code=' + code + '&state=' + state);
    expect(calls.slice(2)).toEqual([{ action: 'pairing/authorize', body: { challenge, state } }]);
    expect(transfers).toEqual([site + '/pairing/start', site + '/pairing/complete']);
    expect(page.cloud.writes).toBe(0);
    await page.goto('/' + fragment(state));
    await expect(page.getByRole('alert')).toContainText('やり直してください');
    expect(calls).toHaveLength(3);
  });
}

test('連携解除は二段階。キャンセルしても解除しない', async ({ page }) => {
  const { calls } = await mockVoice(page, { connected: true });
  await page.goto('/');
  const dialog = await openSettings(page);
  await dialog.getByRole('button', { name: '連携を解除' }).click();
  await expect(dialog.getByText(/登録済みの食品は残ります/)).toBeVisible();
  await dialog.getByRole('button', { name: '戻る' }).click();
  expect(calls).toHaveLength(1);
  await dialog.getByRole('button', { name: '連携を解除' }).click();
  await dialog.getByRole('button', { name: '解除する' }).click();
  await expect(dialog.getByRole('status')).toContainText('連携を解除しました');
  expect(calls.slice(1)).toEqual([{ action: 'connection/revoke', body: {} }]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(page.cloud.writes).toBe(0);
});

test('未開始の要求やアカウントが違う要求は認可前に拒否', async ({ page }) => {
  const { calls } = await mockVoice(page);
  const state = '0'.repeat(64);
  await page.goto('/' + fragment(state));
  await expect(page.getByRole('alert')).toContainText('やり直してください');
  await page.evaluate(({ site, state }) => sessionStorage.setItem('tabedoki:voice:pending',
    JSON.stringify({ userId: 'other', state, site, expires: Date.now() + 60_000 })), { site, state });
  await page.goto('/?reload=1');
  await page.goto('/' + fragment(state));
  await expect(page.getByRole('alert')).toContainText('やり直してください');
  expect(calls).toHaveLength(0);
});

test('応答state不一致ではSiteに認可コードを渡さない', async ({ page }) => {
  const { transfers } = await mockVoice(page, { mismatch: true });
  await page.goto('/');
  const dialog = await openSettings(page);
  await dialog.getByRole('button', { name: '連携を始める' }).click();
  await page.waitForURL(site + '/pairing/start#state=*');
  const state = new URLSearchParams(new URL(page.url()).hash.slice(1)).get('state');
  await page.goto('/' + fragment(state));
  await dialog.getByRole('button', { name: '食品の追加を許可する' }).click();
  await expect(dialog.getByRole('alert')).toContainText('やり直してください');
  expect(transfers).toEqual([site + '/pairing/start']);
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(code);
});

test('連携状況を確認できないときは未連携扱いにせず外部メッセージも表示しない', async ({ page }) => {
  const { calls } = await mockVoice(page, { offline: true });
  await page.goto('/');
  const dialog = await openSettings(page);
  await expect(dialog.getByRole('alert')).toContainText('連携状況を取得できません');
  await expect(dialog).not.toContainText('private response text');
  await expect(dialog.getByRole('button', { name: '連携を始める' })).toHaveCount(0);
  expect(calls).toHaveLength(1);
});
