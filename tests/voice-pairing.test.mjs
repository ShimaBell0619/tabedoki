import assert from 'node:assert/strict';
import test from 'node:test';
import { siteFor } from '../src/features/voice/pairing.ts';

test('音声連携は既定オフ。明示した単一のHTTPS Site以外に遷移しない', () => {
  const site = 'https://voice-fixture.chatgpt.site';
  for (const flag of [undefined, '', '1', 'false', 'TRUE']) assert.equal(siteFor(flag, site), null);
  for (const origin of [undefined, '', 'https://*.chatgpt.site', 'https://chatgpt.site', 'http://voice.chatgpt.site',
    site + ':443', site + '/', site + '/pairing', site + '?next=foo', site + '#data',
    site + '.example.org', site + '@example.org', 'https://a.b.chatgpt.site']) {
    assert.equal(siteFor('true', origin), null);
  }
  assert.equal(siteFor('true', site), site);
});
