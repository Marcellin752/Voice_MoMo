import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getVoiceLanguage, setVoiceLanguage } from './voiceLanguage.ts';

test('français par défaut, le choix du fon est conservé', () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  };
  assert.equal(getVoiceLanguage(), 'fr');
  setVoiceLanguage('fon');
  assert.equal(getVoiceLanguage(), 'fon');
});
