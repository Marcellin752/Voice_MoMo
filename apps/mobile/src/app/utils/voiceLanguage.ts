/** Langue de la voix : français (défaut) ou fon. En fon, le service ne comprend que le solde. */
export type VoiceLanguage = 'fr' | 'fon';
/** Phrases fon enregistrées par un locuteur natif : public/fon/<nom>.mp3 */
export type FonClip = 'unknown' | 'unavailable' | 'pin';

const KEY = 'voicemomo_voice_language';

export function getVoiceLanguage(): VoiceLanguage {
  return globalThis.localStorage?.getItem(KEY) === 'fon' ? 'fon' : 'fr';
}

export function setVoiceLanguage(language: VoiceLanguage): void {
  globalThis.localStorage?.setItem(KEY, language);
}
