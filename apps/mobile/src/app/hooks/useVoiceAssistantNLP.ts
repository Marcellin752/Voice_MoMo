import { useState, useEffect, useCallback, useRef } from 'react';
import { executeVoiceCommand } from '../services/ussd.service';
import { useAuth } from '../contexts/AuthContext';
import {
  formatAmbiguityVoicePrompt,
  isCancelSpeech,
  isConfirmSpeech,
  matchContactFromSpeech,
} from '../utils/voiceSelection';
import {
  startProgressiveFeedback,
  NLP_PROCESSING_STEPS,
  USSD_PROCESSING_STEPS,
  type ProgressiveStep,
} from '../utils/progressiveFeedback';
import { playListeningStartCue } from '../utils/audioCues';
import {
  VOICE_BIOMETRIC_MAX_ATTEMPTS,
  appendBiometricJournal,
  buildBiometricChallenge,
  learnFromUserSpeech,
  verifyOrLearnFromCommandAudio,
  verifyVoiceBiometric,
  wipeSecret,
} from '../services/voiceBiometric.service';
import { buildTransferConfirmSpeech } from '../utils/speakableName';
import { NlpRequestError, requestNlp, warmUpNlp } from '../utils/nlpClient';
import { getVoiceLanguage, type FonClip } from '../utils/voiceLanguage';

type AssistantStatus =
  | 'idle'
  | 'listening'
  | 'processing'
  | 'success'
  | 'error'
  | 'awaiting_confirmation'
  | 'awaiting_disambiguation'
  | 'awaiting_voice_biometric'
  | 'awaiting_pin';

const SENSITIVE_INTENTS = new Set([
  'transfer',
  'momo_send',
  'deposit',
  'momo_deposit',
  'withdraw',
  'withdraw_gab',
  'recharge',
  'bill_payment',
  'balance',
  'momo_balance',
  'internet_day',
  'internet_week',
  'internet_month',
  'internet_unlimited',
  'gopack_day',
  'gopack_week',
  'gopack_month',
]);

/** Intentions « portefeuille » : un montant vers un destinataire (contact à résoudre sur l'appareil). */
const WALLET_INTENTS = ['transfer', 'momo_send', 'deposit', 'momo_deposit'];

interface ParsedResponse {
  success: boolean;
  intent: string;
  amount?: number;
  recipient?: string;
  currency?: string;
  bill_type?: string;
  needs_confirmation: boolean;
  requires_confirmation?: boolean;
  confirmation_message: string;
  understood_text: string;
  metadata: any;
  transaction_id?: string;
  message?: string;
  audio_base64?: string;
  data?: any;
}

interface VoiceHookReturn {
  status: AssistantStatus;
  transcript: string;
  feedback: string;
  parsedIntent: ParsedResponse | null;
  startListening: () => void;
  stopListening: () => void;
  confirmAction: () => void;
  cancelAction: () => void;
  isListening: boolean;
  /** L'app est en train de parler (un tap sur le micro l'interrompt et ouvre l'écoute). */
  isSpeaking: boolean;
  ambiguityContacts: any[] | null;
  ambiguityQuery: string;
  resolveAmbiguity: (contact: { name: string; phone: string }) => void;
  closeAmbiguityModal: () => void;
  showPinModal: boolean;
  pinPrompt: string;
  executeTransferWithPin: (pin: string) => Promise<void>;
  cancelPinModal: () => void;
}

export function useVoiceAssistantNLP(
  // @ts-ignore - Vite environment variables
  nlpApiUrl: string = (import.meta.env.VITE_VOICE_AI_URL as string | undefined) || 'http://localhost:8000',
  jwtToken?: string
): VoiceHookReturn {
  const [status, setStatus] = useState<AssistantStatus>('idle');
  const [transcript, setTranscript] = useState('');
  const [feedback, setFeedback] = useState('');
  const [parsedIntent, setParsedIntent] = useState<ParsedResponse | null>(null);
  const [isListening, setIsListening] = useState(false);
  const statusRef = useRef<AssistantStatus>('idle');

  const [ambiguityContacts, setAmbiguityContacts] = useState<any[] | null>(null);
  const [ambiguityQuery, setAmbiguityQuery] = useState('');
  /** `beforeConfirmation` : choix du contact demandé AVANT la question « oui / non » (homonymes). */
  const ambiguityContextRef = useRef<{ intent: string; data: any; beforeConfirmation?: boolean } | null>(null);
  const ambiguityContactsRef = useRef<any[] | null>(null);
  /** Contact choisi (par tap ou à la voix) pour la demande en cours : c'est SON numéro qui part en USSD. */
  const chosenRecipientRef = useRef<{ name: string; phone: string } | null>(null);
  /** Dernière demande comprise par le NLP (source locale si /api/confirm échoue, voir confirmAction). */
  const parsedIntentRef = useRef<ParsedResponse | null>(null);
  const biometricVerifiedRef = useRef(false);
  const speakChainRef = useRef<Promise<void>>(Promise.resolve());

  const { resetSessionActivity, logout } = useAuth();

  const [showPinModal, setShowPinModal] = useState(false);
  const [pinContext, setPinContext] = useState<{ intent: string; data: any } | null>(null);
  // Message contextuel affiché dans la modale PIN (transfert vs consultation solde)
  const [pinPrompt, setPinPrompt] = useState('Saisissez votre code PIN MTN sur le clavier (ne le dictez jamais).');

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recorderMimeTypeRef = useRef<string>('audio/webm');
  const streamRef = useRef<MediaStream | null>(null);
  const tokenRef = useRef<string | null>(null);
  const transactionIdRef = useRef<string | null>(null);
  const biometricAttemptsRef = useRef(0);
  const biometricModeRef = useRef(false);
  const pendingAfterBiometricRef = useRef<null | (() => Promise<void>)>(null);
  const biometricTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const biometricChallengeRef = useRef<string>('Je confirme que c\'est bien moi');
  /** Dernier audio utilisateur (commande / oui) — utilisé pour apprendre / vérifier sans enrôlement. */
  const lastUserAudioRef = useRef<Blob | null>(null);

  useEffect(() => {
    ambiguityContactsRef.current = ambiguityContacts;
  }, [ambiguityContacts]);

  useEffect(() => {
    const token = jwtToken || localStorage.getItem('momo.auth.token');
    tokenRef.current = token;
  }, [jwtToken]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  /**
   * Phase de dialogue en cours (confirmation / choix de contact / PIN), indépendante du statut
   * du micro. Le ré-armement automatique du micro passe `status` à 'listening' puis 'processing' :
   * sans cette référence, le « oui » ou le « 2 » de l'utilisateur était traité comme une NOUVELLE
   * commande (et la modale de choix, liée au statut, se refermait au bout de 1,8 s).
   */
  const phaseRef = useRef<'awaiting_confirmation' | 'awaiting_disambiguation' | 'awaiting_pin' | null>(null);

  const updateStatus = useCallback((newStatus: AssistantStatus) => {
    console.log(`[STATUS] ${statusRef.current} -> ${newStatus}`);
    setStatus(newStatus);
    statusRef.current = newStatus;
    if (
      newStatus === 'awaiting_confirmation' ||
      newStatus === 'awaiting_disambiguation' ||
      newStatus === 'awaiting_pin'
    ) {
      phaseRef.current = newStatus;
    } else if (newStatus === 'idle' || newStatus === 'success' || newStatus === 'error') {
      phaseRef.current = null;
    }
    // 'listening' / 'processing' / 'awaiting_voice_biometric' : la phase en cours est conservée.
  }, []);

  // UX Fix #9: Reprise automatique après échec de compréhension (1 tentative max)
  const autoRetryRef = useRef(0);
  const startListeningRef = useRef<((isAutoRetry?: boolean) => void) | null>(null);

  // UX Fix #11: Epoch d'annulation — toute réponse arrivée après un "Annuler"
  // est ignorée pour ne pas déclencher l'USSD d'une transaction annulée
  const cancelEpochRef = useRef(0);

  // UX Fix #3: Feedback progressif pendant les traitements longs
  const stopProgressiveRef = useRef<(() => void) | null>(null);

  const beginProcessingFeedback = useCallback((steps: ProgressiveStep[] = NLP_PROCESSING_STEPS) => {
    stopProgressiveRef.current?.();
    stopProgressiveRef.current = startProgressiveFeedback(setFeedback, steps);
  }, []);

  const endProcessingFeedback = useCallback(() => {
    stopProgressiveRef.current?.();
    stopProgressiveRef.current = null;
  }, []);

  useEffect(() => {
    return () => { stopProgressiveRef.current?.(); };
  }, []);

  // Réveiller le service NLP (Render gratuit) dès l'arrivée sur l'écran principal, avant la
  // première commande vocale.
  useEffect(() => {
    warmUpNlp(nlpApiUrl);
  }, [nlpApiUrl]);

  // Ré-arme le micro après confirmation / désambiguïsation uniquement.
  // Biométrie : le micro démarre APRÈS la fin du TTS (voir requestVoiceBiometric).
  // PIN : jamais de micro (saisie clavier uniquement).
  useEffect(() => {
    if (status !== 'awaiting_confirmation' && status !== 'awaiting_disambiguation') {
      return;
    }
    // La consigne est déjà lue en entier avant d'entrer dans la phase : délai court.
    const delay = setTimeout(() => {
      startListeningRef.current?.(true);
    }, 700);
    return () => clearTimeout(delay);
  }, [status]);

  /**
   * Interruption de la voix de l'app (« barge-in ») : l'utilisateur touche le micro ou un contact
   * pendant que l'app parle → on se tait tout de suite, et le `speakFeedback` en cours renvoie
   * `false` pour que l'appelant n'enchaîne pas sur une étape déjà dépassée.
   */
  const speechEpochRef = useRef(0);
  const speechInterruptRef = useRef<(() => void) | null>(null);
  /** Phase que le message en cours de lecture ouvrira à la fin (pour qu'un tap l'ouvre tout de suite). */
  const pendingPromptPhaseRef = useRef<'awaiting_confirmation' | 'awaiting_disambiguation' | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const speakingCountRef = useRef(0);

  const stopSpeaking = useCallback(async () => {
    speechEpochRef.current += 1;
    speechInterruptRef.current?.();
    speechInterruptRef.current = null;
    pendingPromptPhaseRef.current = null;
    try {
      const { TextToSpeech } = await import('@capacitor-community/text-to-speech');
      await TextToSpeech.stop().catch(() => {});
    } catch { /* plugin absent (web) */ }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }, []);

  /**
   * Lit `text` ; renvoie `true` si la lecture est allée au bout, `false` si elle a été interrompue.
   *
   * Important : le plugin natif ne règle JAMAIS la promesse de `speak()` quand `stop()` l'interrompt
   * (Android : `requests.clear()` sans onStop). Sans garde-fou, la file `speakChainRef` restait
   * bloquée à vie après une interruption et plus aucune consigne n'était lue ni aucune phase ouverte
   * (écran figé après « oui »). La lecture est donc bornée par l'interruption ET par un délai
   * proportionnel au texte.
   */
  const speakFeedback = async (text: string, fonClip?: FonClip): Promise<boolean> => {
    const epoch = speechEpochRef.current;
    let interrupted = false;
    let signalInterrupt: () => void = () => {};
    const interruptPromise = new Promise<void>((resolve) => {
      signalInterrupt = () => { interrupted = true; resolve(); };
    });
    const clip = fonClip && getVoiceLanguage() === 'fon' ? new Audio(`/fon/${fonClip}.mp3`) : null;
    const maxMs = clip ? 20000 : Math.min(20000, Math.max(3000, text.length * 90));
    const timeoutPromise = new Promise<void>((resolve) => setTimeout(resolve, maxMs));

    const run = async () => {
      if (epoch !== speechEpochRef.current) { interrupted = true; return; } // interrompu avant de commencer
      speechInterruptRef.current = signalInterrupt;
      try {
        const native = (async () => {
          const { TextToSpeech } = await import('@capacitor-community/text-to-speech');
          await TextToSpeech.stop().catch(() => {});
          if (clip) {
            try {
              await new Promise<void>((resolve, reject) => {
                clip.onended = () => resolve();
                clip.onerror = () => reject(new Error('clip fon absent'));
                clip.play().catch(reject);
              });
              return;
            } catch {
              // Phrase pas encore enregistrée : on la dit en français.
              if (interrupted) return;
            }
          }
          await TextToSpeech.speak({
            text: text,
            lang: 'fr-FR',
            rate: 1.0,
            pitch: 1.0,
            volume: 1.0,
            category: 'ambient',
          });
        })();
        native.catch(() => {}); // évite un « unhandled rejection » si l'échec arrive après l'interruption
        await Promise.race([native, interruptPromise, timeoutPromise]);
        clip?.pause();
      } catch (e) {
        if (interrupted) return;
        console.warn('⚠️ [TTS] Fallback Web Speech API', e);
        if (!('speechSynthesis' in window)) return;
        window.speechSynthesis.cancel();
        await new Promise<void>((resolve) => {
          const utterance = new SpeechSynthesisUtterance(text);
          utterance.lang = 'fr-FR';
          const voices = window.speechSynthesis.getVoices();
          const frenchVoice = voices.find(v => v.lang.startsWith('fr'));
          if (frenchVoice) utterance.voice = frenchVoice;
          utterance.onend = () => resolve();
          utterance.onerror = () => resolve();
          window.speechSynthesis.speak(utterance);
          interruptPromise.then(resolve);
          setTimeout(resolve, Math.min(15000, Math.max(2500, text.length * 80)));
        });
      } finally {
        if (speechInterruptRef.current === signalInterrupt) speechInterruptRef.current = null;
      }
    };
    const next = speakChainRef.current.then(run, run);
    speakChainRef.current = next.catch(() => {});
    speakingCountRef.current += 1;
    setIsSpeaking(true);
    try {
      await next;
    } finally {
      speakingCountRef.current -= 1;
      if (speakingCountRef.current <= 0) { speakingCountRef.current = 0; setIsSpeaking(false); }
    }
    return !interrupted && epoch === speechEpochRef.current;
  };

  /**
   * Lit une consigne puis ouvre la phase correspondante (le micro se ré-arme ensuite tout seul).
   * Si l'utilisateur interrompt (tap micro / tap contact), c'est l'interrupteur qui fixe l'état.
   */
  const speakThenAwait = async (text: string, nextPhase: 'awaiting_confirmation' | 'awaiting_disambiguation') => {
    pendingPromptPhaseRef.current = nextPhase;
    const completed = await speakFeedback(text);
    if (completed && pendingPromptPhaseRef.current === nextPhase) {
      pendingPromptPhaseRef.current = null;
      updateStatus(nextPhase);
    }
  };

  const playAudioResponse = async (base64Audio: string): Promise<void> => {
    return new Promise(async (resolve) => {
      try {
        try {
          const { TextToSpeech } = await import('@capacitor-community/text-to-speech');
          await TextToSpeech.stop().catch(() => {});
        } catch { /* ignore */ }
        if ('speechSynthesis' in window) window.speechSynthesis.cancel();

        const binaryString = atob(base64Audio);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
          bytes[i] = binaryString.charCodeAt(i);
        }
        const audioBlob = new Blob([bytes.buffer], { type: 'audio/mpeg' });
        const audioUrl = URL.createObjectURL(audioBlob);
        const audio = new Audio(audioUrl);
        audio.onended = () => { URL.revokeObjectURL(audioUrl); resolve(); };
        audio.onerror = () => { URL.revokeObjectURL(audioUrl); resolve(); };
        audio.play().catch(() => resolve());
        setTimeout(resolve, 30000);
      } catch (error) {
        console.error('❌ Erreur décodage audio:', error);
        resolve();
      }
    });
  };

  /**
   * Pose la question de confirmation en répétant la demande (montant, destinataire exact, réseau,
   * frais Linka), puis ouvre la phase « oui / non ». `chosen` = contact retenu (gagnant net ou
   * choisi par l'utilisateur) ; sans contact, on répète le nom tel qu'entendu.
   */
  const askConfirmation = async (
    intent: string,
    amount: number,
    recipientLabel: string,
    chosen: { name?: string; phone: string } | null
  ) => {
    const operation: 'envoyer' | 'déposer' = ['deposit', 'momo_deposit'].includes(intent) ? 'déposer' : 'envoyer';
    let linkaFees: number | null = null;
    let networkLabel: string | null = null;

    if (chosen?.phone) {
      chosenRecipientRef.current = { name: chosen.name || recipientLabel, phone: chosen.phone };
      try {
        const { InterNetworkTransferEngine } = await import('../services/ussd_engine/InterNetworkTransferEngine');
        const { NetworkDetector, MobileNetwork } = await import('../services/engine/NetworkDetector');
        const { StorageService } = await import('../services/storage.service');
        const authUser = await StorageService.get<{ phone?: string }>('momo.auth.user');
        const network = NetworkDetector.detectNetwork(chosen.phone);
        if (authUser?.phone) {
          const engine = new InterNetworkTransferEngine(authUser.phone, chosen.phone);
          const info = engine.getTransferInfo();
          if (network !== MobileNetwork.UNKNOWN && info.service === 'Linka Send') {
            linkaFees = engine.getTransferFees(amount);
            networkLabel = NetworkDetector.getNetworkLabel(network);
          } else if (network === MobileNetwork.MTN) {
            networkLabel = 'MTN';
          }
        }
      } catch (e) {
        console.warn('⚠️ [FEES] Impossible d\'estimer les frais avant confirmation:', e);
      }
    } else {
      chosenRecipientRef.current = null;
    }

    // Écran : nom complet ; oral : prénom + 4 derniers chiffres (TTS fiable), toujours en local
    const { speech, display } = buildTransferConfirmSpeech({
      amount,
      name: chosen?.name || recipientLabel,
      phone: chosen?.phone || null,
      linkaFees,
      networkLabel,
      operation,
    });
    setFeedback(display);
    await speakThenAwait(speech, 'awaiting_confirmation');
  };

  const startLiveBiometricChallenge = useCallback(async (onSuccess: () => Promise<void>) => {
    pendingAfterBiometricRef.current = onSuccess;
    biometricModeRef.current = true;
    const challenge = buildBiometricChallenge();
    biometricChallengeRef.current = challenge.phrase;
    updateStatus('awaiting_voice_biometric');
    const msg = `Pour confirmer que c'est bien vous, dites : ${challenge.phrase}`;
    setFeedback(msg);
    setTranscript('');
    await speakFeedback(msg);
    if (statusRef.current === 'awaiting_voice_biometric') {
      startListeningRef.current?.(true);
    }
  }, [updateStatus]);

  /**
   * Vérifie la voix à partir de l'audio déjà capturé (comme Siri).
   * Pas d'enrôlement forcé : pendant l'apprentissage on laisse passer.
   * Challenge live uniquement si le profil est prêt et la voix ne match pas.
   */
  const requestVoiceBiometric = useCallback(async (onSuccess: () => Promise<void>) => {
    if (biometricVerifiedRef.current) {
      await onSuccess();
      return { enrolled: true, awaiting: false as const };
    }

    const check = await verifyOrLearnFromCommandAudio(lastUserAudioRef.current);
    if (check.ok) {
      biometricVerifiedRef.current = true;
      biometricAttemptsRef.current = 0;
      if (check.learning) {
        setFeedback('Voix en cours d\'apprentissage…');
      }
      await onSuccess();
      return { enrolled: true, awaiting: false as const };
    }

    // Profil prêt mais voix non reconnue → une chance en direct
    await startLiveBiometricChallenge(onSuccess);
    return { enrolled: true, awaiting: true as const };
  }, [startLiveBiometricChallenge]);

  const handleBiometricAudio = useCallback(async (audioBlob: Blob) => {
    biometricModeRef.current = false;
    lastUserAudioRef.current = audioBlob;
    updateStatus('processing');
    setFeedback('Vérification de votre voix…');
    try {
      const result = await verifyVoiceBiometric(audioBlob);
      if (result.learning || !result.enrolled) {
        biometricAttemptsRef.current = 0;
        biometricVerifiedRef.current = true;
        const next = pendingAfterBiometricRef.current;
        pendingAfterBiometricRef.current = null;
        if (next) await next();
        return;
      }
      if (result.replayBlocked) {
        biometricAttemptsRef.current += 1;
        const left = VOICE_BIOMETRIC_MAX_ATTEMPTS - biometricAttemptsRef.current;
        if (left <= 0) {
          await appendBiometricJournal('lockout', { detail: 'replay' });
          updateStatus('error');
          setFeedback('Enregistrement audio suspect. Sécurité : déconnexion.');
          await speakFeedback('Enregistrement suspect. Déconnexion.');
          biometricAttemptsRef.current = 0;
          pendingAfterBiometricRef.current = null;
          setTimeout(() => logout(), 1500);
          return;
        }
        updateStatus('awaiting_voice_biometric');
        biometricModeRef.current = true;
        const challenge = buildBiometricChallenge();
        biometricChallengeRef.current = challenge.phrase;
        const msg = `Enregistrement suspect. Il reste ${left} essai. Parlez en direct : ${challenge.phrase}`;
        setFeedback(msg);
        await speakFeedback(msg);
        if (statusRef.current === 'awaiting_voice_biometric') {
          startListeningRef.current?.(true);
        }
        return;
      }
      if (!result.matched) {
        biometricAttemptsRef.current += 1;
        const left = VOICE_BIOMETRIC_MAX_ATTEMPTS - biometricAttemptsRef.current;
        if (left <= 0) {
          await appendBiometricJournal('lockout', { score: result.score });
          updateStatus('error');
          setFeedback('Voix non reconnue. Sécurité : déconnexion.');
          await speakFeedback('Voix non reconnue. Déconnexion pour protéger votre compte.');
          biometricAttemptsRef.current = 0;
          biometricVerifiedRef.current = false;
          pendingAfterBiometricRef.current = null;
          setTimeout(() => logout(), 1500);
          return;
        }
        updateStatus('awaiting_voice_biometric');
        biometricModeRef.current = true;
        const challenge = buildBiometricChallenge();
        biometricChallengeRef.current = challenge.phrase;
        const msg = `Voix non reconnue. Il vous reste ${left} essai. Dites : ${challenge.phrase}`;
        setFeedback(msg);
        await speakFeedback(msg);
        if (statusRef.current === 'awaiting_voice_biometric') {
          startListeningRef.current?.(true);
        }
        return;
      }

      biometricAttemptsRef.current = 0;
      biometricVerifiedRef.current = true;
      const next = pendingAfterBiometricRef.current;
      pendingAfterBiometricRef.current = null;
      if (next) await next();
    } catch (e: any) {
      updateStatus('error');
      setFeedback(e?.message || 'Échec de la vérification vocale.');
      await speakFeedback('Échec de la vérification vocale. Réessayez.');
      setTimeout(() => updateStatus('idle'), 8000);
    }
  }, [logout, updateStatus]);

  const openSecurePinPrompt = useCallback((intent: string, data: any) => {
    setPinContext({ intent, data });
    setShowPinModal(true);
    updateStatus('awaiting_pin');

    if (data?.mode === 'balance') {
      const pinMsg = 'Pour consulter votre solde à jour, saisissez votre code PIN MTN sur le clavier (ne le dictez pas).';
      setPinPrompt(pinMsg);
      setFeedback(pinMsg);
      speakFeedback('Saisissez votre code PIN MTN sur le clavier pour consulter le solde.', 'pin');
      return;
    }

    const amount = data?.amount || '...';
    const recipient = data?.recipientName || data?.phone || '...';
    const pinMsg = `Transfert de ${Number(amount).toLocaleString('fr-FR')} francs à ${recipient}. Saisissez votre code PIN MTN sur le clavier.`;
    setPinPrompt(pinMsg);
    setFeedback(pinMsg);
    speakFeedback('Saisissez votre code PIN MTN sur le clavier pour confirmer.', 'pin');
  }, [updateStatus]);

  const triggerUSSD = useCallback(async (intent: string, data: any) => {
    // Rien à exécuter côté USSD : ne jamais annoncer « Opération réussie » dans ce cas.
    if (!intent || ['unknown', 'confirm', 'cancel'].includes(intent)) {
      return {
        success: false,
        message: "Je n'ai pas d'opération à lancer. Dites votre demande, par exemple : envoie 5000 à Maman.",
      };
    }

    const run = async (): Promise<{ success: boolean; message?: string; isAwaiting?: boolean }> => {
      console.log(`📱 [USSD] Intent: ${intent}`, data);
      beginProcessingFeedback(USSD_PROCESSING_STEPS);
      try {
        const ussdResult = await executeVoiceCommand(intent, {
          amount: data?.amount,
          recipient: data?.recipient,
        });
        endProcessingFeedback();

        if (ussdResult.success) {
          return { success: true, message: ussdResult.message };
        }

        const resultAny = ussdResult as any;

        if (resultAny.ambiguity) {
          console.log('🤔 [USSD] Ambiguity detected');
          // La modale s'ouvre tout de suite (liée à ambiguityContacts, pas au statut), on lit la
          // liste, PUIS on passe en attente : le micro se ré-arme après la synthèse vocale,
          // pas pendant (sinon il enregistrait la voix de l'app).
          setAmbiguityContacts(resultAny.ambiguity);
          setAmbiguityQuery(data?.recipient || 'Contact');
          ambiguityContextRef.current = { intent, data };
          const msg = formatAmbiguityVoicePrompt(resultAny.ambiguity, data?.recipient || 'ce nom');
          setFeedback(msg);
          await speakThenAwait(msg, 'awaiting_disambiguation');
          return { success: false, isAwaiting: true };
        }

        if (resultAny.promptPin || resultAny.context?.mode === 'balance') {
          console.log('🔐 [USSD] PIN clavier requis (jamais vocal)');
          openSecurePinPrompt(intent, resultAny.context || { mode: 'balance' });
          return { success: false, isAwaiting: true };
        }

        return { success: false, message: ussdResult.message || 'Échec de l\'opération' };
      } catch (e: any) {
        endProcessingFeedback();
        console.error('❌ [USSD] Erreur:', e);
        return { success: false, message: e.message || 'Erreur USSD' };
      }
    };

    if (SENSITIVE_INTENTS.has(String(intent).toLowerCase())) {
      const gate = await requestVoiceBiometric(async () => {
        const ussdRes = await run();
        if (ussdRes.success) {
          updateStatus('success');
          setFeedback(ussdRes.message || 'OK');
          await speakFeedback(ussdRes.message || 'Opération lancée');
          setTimeout(() => {
            if (statusRef.current === 'success') updateStatus('idle');
          }, 8000);
        } else if (!ussdRes.isAwaiting) {
          updateStatus('error');
          setFeedback(ussdRes.message || 'Échec');
          await speakFeedback(ussdRes.message || 'Échec');
          setTimeout(() => {
            if (statusRef.current === 'error') updateStatus('idle');
          }, 8000);
        }
      });
      // Si challenge live en cours, on attend ; sinon l'opération a déjà démarré
      if (gate.awaiting) return { success: false, isAwaiting: true };
      return { success: false, isAwaiting: true };
    }

    return run();
  }, [updateStatus, beginProcessingFeedback, endProcessingFeedback, requestVoiceBiometric, openSecurePinPrompt]);

  const sendAudioToBackend = async (audioBlob: Blob, filename: string = 'audio.webm') => {
    const epoch = cancelEpochRef.current;
    // La phase de dialogue prime sur le statut du micro (voir phaseRef).
    const captureStatus: AssistantStatus = phaseRef.current ?? statusRef.current;
    lastUserAudioRef.current = audioBlob;
    // Apprentissage passif (style Siri) sur chaque commande / confirmation orale
    void learnFromUserSpeech(audioBlob);
    // Nouvelle commande = nouvelle session biométrique
    if (
      captureStatus !== 'awaiting_confirmation' &&
      captureStatus !== 'awaiting_disambiguation' &&
      captureStatus !== 'awaiting_voice_biometric' &&
      captureStatus !== 'awaiting_pin'
    ) {
      biometricVerifiedRef.current = false;
    }
    resetSessionActivity();
    try {
      updateStatus('processing');
      // UX Fix #3: Messages d'attente échelonnés pendant l'analyse vocale
      beginProcessingFeedback(NLP_PROCESSING_STEPS);
      const formData = new FormData();
      formData.append('audio_file', audioBlob, filename);
      const voiceLanguage = getVoiceLanguage();
      if (voiceLanguage === 'fon') formData.append('language', voiceLanguage);
      let response: Response;
      try {
        response = await requestNlp(nlpApiUrl, '/api/voice-command', {
          method: 'POST',
          body: formData,
          token: tokenRef.current,
        });
      } catch (e) {
        if (e instanceof NlpRequestError && e.status === 401) {
          await logout();
          updateStatus('idle');
          endProcessingFeedback();
          setFeedback('Session expirée. Veuillez vous reconnecter.');
          speakFeedback('Votre session a expiré. Veuillez vous reconnecter.');
          return;
        }
        throw e;
      }
      if (response.status === 503 && voiceLanguage === 'fon') {
        const msg = "Le fon n'est pas disponible pour le moment.";
        endProcessingFeedback();
        updateStatus('error');
        setFeedback(msg);
        speakFeedback(msg, 'unavailable');
        return;
      }
      if (!response.ok) {
        throw new Error(`Erreur backend: ${response.status}`);
      }

      const result: ParsedResponse = await response.json();
      endProcessingFeedback();

      const understood = result.understood_text || '';

      // PIN : jamais traité par la voix / NLP
      if (captureStatus === 'awaiting_pin') {
        updateStatus('awaiting_pin');
        setFeedback('Utilisez le clavier pour saisir votre PIN. Ne le dictez jamais.');
        speakFeedback('Utilisez le clavier pour votre code PIN.', 'pin');
        return;
      }

      if (captureStatus === 'awaiting_disambiguation' && ambiguityContactsRef.current?.length) {
        if (result.intent === 'cancel' || isCancelSpeech(understood)) {
          await cancelAction();
          return;
        }
        const match = matchContactFromSpeech(understood, ambiguityContactsRef.current);
        if (match) {
          await resolveAmbiguity(match);
          return;
        }
        const msg = formatAmbiguityVoicePrompt(ambiguityContactsRef.current, ambiguityQuery);
        setFeedback(msg);
        await speakThenAwait('Je n\'ai pas reconnu ce contact. ' + msg, 'awaiting_disambiguation');
        return;
      }

      if (captureStatus === 'awaiting_confirmation') {
        if (result.intent === 'confirm' || isConfirmSpeech(understood)) {
          await confirmAction();
          return;
        }
        if (result.intent === 'cancel' || isCancelSpeech(understood)) {
          await cancelAction();
          return;
        }
        const msg = 'Dites oui pour confirmer, ou non pour annuler.';
        setFeedback(msg);
        await speakThenAwait(msg, 'awaiting_confirmation');
        return;
      }

      // UX Fix #11: L'utilisateur a annulé pendant l'analyse → ne rien exécuter
      if (epoch !== cancelEpochRef.current) {
        console.log('🛑 [NLP] Réponse ignorée : annulée par l\'utilisateur');
        return;
      }

      setParsedIntent(result);
      parsedIntentRef.current = result;
      setTranscript(result.understood_text || '');
      if (result.transaction_id) transactionIdRef.current = result.transaction_id;

      const feedbackMsg = result.message || result.confirmation_message || 'Action exécutée';
      setFeedback(feedbackMsg);

      // UX Fix #11: Commande vocale "stop" / "annule" → annuler la transaction active
      if (result.intent === 'cancel') {
        autoRetryRef.current = 0;
        const { cancelActiveTransaction } = await import('../services/ussd_engine/MoMoTransactionEngine');
        const cancelRes = cancelActiveTransaction();
        const msg = cancelRes.cancelled ? cancelRes.message : (result.message || 'Action annulée.');
        updateStatus('success');
        setFeedback(msg);
        speakFeedback(msg);
        setParsedIntent(null);
        setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
        return;
      }

      if (result.needs_confirmation || result.requires_confirmation) {
        autoRetryRef.current = 0;
        chosenRecipientRef.current = null;
        const intent = String(result.intent || '').toLowerCase();
        const amount = result.amount ?? result.data?.amount;
        const recipient = result.recipient || result.data?.recipient;

        if (WALLET_INTENTS.includes(intent) && amount && recipient) {
          // Résoudre le contact AVANT de poser la question : s'il y a plusieurs homonymes,
          // l'utilisateur choisit d'abord, puis confirme la bonne personne (nom + numéro).
          let contacts: any[] = [];
          let clearWinner: any = null;
          try {
            const { ContactResolverService } = await import('../services/engine/ContactResolverService');
            contacts = (await new ContactResolverService().resolve(String(recipient))) || [];
            clearWinner = ContactResolverService.pickClearWinner(contacts);
          } catch (e) {
            console.warn('⚠️ [CONTACTS] Résolution impossible avant confirmation:', e);
          }

          if (!clearWinner && contacts.length > 0) {
            const candidates = contacts.slice(0, 5);
            setAmbiguityContacts(candidates);
            setAmbiguityQuery(String(recipient));
            ambiguityContextRef.current = { intent, data: { amount, recipient }, beforeConfirmation: true };
            const msg = formatAmbiguityVoicePrompt(candidates, String(recipient));
            setFeedback(msg);
            await speakThenAwait(msg, 'awaiting_disambiguation');
            return;
          }

          await askConfirmation(intent, Number(amount), String(recipient), clearWinner);
          return;
        }

        // Autres intentions (retrait, forfait…) : on répète le message du NLP, en TTS local
        await speakThenAwait(feedbackMsg, 'awaiting_confirmation');
      } else {
        if (result.success && result.intent !== 'help') {
          autoRetryRef.current = 0;
          const ussdRes = await triggerUSSD(result.intent, result.data || result);
          if (ussdRes.success) {
            updateStatus('success');
            const spoken = ussdRes.message || 'Opération réussie.';
            setFeedback(spoken);
            speakFeedback(spoken);
            // UX Fix #13: Délai plus long pour lire le message
        setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
          } else if (!(ussdRes as any).isAwaiting) {
            updateStatus('error');
            const spoken = ussdRes.message || 'Une erreur est survenue.';
            setFeedback(spoken);
            speakFeedback(spoken);
            // UX Fix #13: Délai plus long pour lire le message
        setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 8000);
          }
        } else {
          const notUnderstood = !result.success || result.intent === 'unknown';

          // UX Fix #9: Reprise automatique de l'écoute après échec de compréhension
          if (notUnderstood && autoRetryRef.current < 1) {
            autoRetryRef.current += 1;
            updateStatus('error');
            if (result.audio_base64) await playAudioResponse(result.audio_base64);
            else await speakFeedback(feedbackMsg, 'unknown');
            if (epoch !== cancelEpochRef.current) return;
            setFeedback("J'écoute à nouveau...");
            startListeningRef.current?.(true);
            return;
          }

          if (!notUnderstood) autoRetryRef.current = 0;
          updateStatus(notUnderstood ? 'error' : 'success');
          if (result.audio_base64) await playAudioResponse(result.audio_base64);
          else speakFeedback(feedbackMsg, notUnderstood ? 'unknown' : undefined);
          // UX Fix #13: Délai plus long pour lire le message
          setTimeout(() => { if (statusRef.current === 'success' || statusRef.current === 'error') updateStatus('idle'); }, 8000);
        }
      }
    } catch (error: any) {
      endProcessingFeedback();
      console.error('❌ Erreur audio:', error);
      // En pleine réponse (« oui » / choix de contact), une panne réseau ou un délai du serveur
      // vocal ne doit pas faire perdre l'opération : on repose la question.
      if (
        epoch === cancelEpochRef.current &&
        (captureStatus === 'awaiting_confirmation' || captureStatus === 'awaiting_disambiguation')
      ) {
        const again =
          captureStatus === 'awaiting_confirmation'
            ? "Je n'ai pas bien entendu. Dites oui pour confirmer, ou non pour annuler."
            : "Je n'ai pas bien entendu. Touchez le bon contact, ou dites sa position.";
        setFeedback(again);
        await speakThenAwait(again, captureStatus);
        return;
      }
      updateStatus('error');
      const msg =
        error instanceof NlpRequestError
          ? error.message
          : "Je n'ai pas pu traiter votre demande. Vérifiez votre connexion internet et réessayez.";
      setFeedback(msg);
      speakFeedback(msg);
      setTimeout(() => updateStatus('idle'), 8000);
    }
  };

  // UX Fix #9: `isAutoRetry === true` uniquement lors d'une relance automatique
  // (un clic utilisateur passe un event en premier argument → compteur remis à zéro)
  const startListening = useCallback(async (isAutoRetry?: unknown) => {
    if (isAutoRetry !== true) autoRetryRef.current = 0;
    // Pendant la saisie PIN : micro désactivé (confidentialité)
    if (statusRef.current === 'awaiting_pin' || showPinModal) {
      setFeedback('Saisissez votre PIN sur le clavier uniquement.');
      return;
    }
    // Déjà en train d'enregistrer (ex. l'utilisateur a touché le micro juste avant le
    // ré-armement automatique) : ne pas ouvrir un second enregistreur.
    if (mediaRecorderRef.current?.state === 'recording') return;
    // L'app parle encore ? L'utilisateur veut répondre : on se tait, on ouvre la phase que la
    // consigne allait ouvrir, et on écoute tout de suite.
    const pendingPhase = pendingPromptPhaseRef.current;
    await stopSpeaking();
    if (pendingPhase) updateStatus(pendingPhase);
    resetSessionActivity();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];
      recorderMimeTypeRef.current = mediaRecorder.mimeType || 'audio/webm';
      mediaRecorder.ondataavailable = (e) => audioChunksRef.current.push(e.data);
      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunksRef.current, { type: recorderMimeTypeRef.current });
        if (audioBlob.size <= 0) {
          // Rien capté : ne pas rester figé en « traitement ». On rouvre la phase en cours
          // (le micro se ré-arme) ou on revient au repos.
          const phase = phaseRef.current;
          setFeedback("Je n'ai rien entendu. Parlez, puis touchez le micro pour finir.");
          updateStatus(phase && phase !== 'awaiting_pin' ? phase : 'idle');
          return;
        }
        // Biométrie : traitement 100 % local, jamais envoyé au NLP
        if (biometricModeRef.current || statusRef.current === 'awaiting_voice_biometric') {
          await handleBiometricAudio(audioBlob);
          return;
        }
        await sendAudioToBackend(audioBlob);
      };
      mediaRecorder.start();
      updateStatus(biometricModeRef.current ? 'awaiting_voice_biometric' : 'listening');
      setIsListening(true);
      playListeningStartCue();
      if (biometricModeRef.current) {
        setFeedback(`Dites : ${biometricChallengeRef.current}`);
        if (biometricTimerRef.current) clearTimeout(biometricTimerRef.current);
        biometricTimerRef.current = setTimeout(() => {
          if (mediaRecorderRef.current?.state === 'recording') {
            mediaRecorderRef.current.stop();
            streamRef.current?.getTracks().forEach((t) => t.stop());
            setIsListening(false);
          }
        }, 3500);
      } else {
        setFeedback('Je vous écoute... Dites par exemple: "Envoie 5000 à Maman"');
      }
    } catch (e: any) {
      updateStatus('error');
      setFeedback('Microphone inaccessible');
    }
  }, [updateStatus, showPinModal, handleBiometricAudio, resetSessionActivity, stopSpeaking]);

  useEffect(() => {
    startListeningRef.current = startListening;
  }, [startListening]);

  const stopListening = useCallback(() => {
    if (mediaRecorderRef.current?.state === 'recording') {
      mediaRecorderRef.current.stop();
      streamRef.current?.getTracks().forEach(t => t.stop());
      setIsListening(false);
      updateStatus('processing');
    }
  }, [updateStatus]);

  const confirmAction = useCallback(async () => {
    if (!transactionIdRef.current) {
      // Ne pas rester bloqué en 'processing' sans rien dire.
      updateStatus('error');
      const msg = "Je n'ai plus la demande à confirmer. Redites-la, s'il vous plaît.";
      setFeedback(msg);
      speakFeedback(msg);
      setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 5000);
      return;
    }
    const epoch = cancelEpochRef.current;
    try {
      updateStatus('processing');
      // UX Fix #3: Messages d'attente échelonnés pendant la confirmation
      beginProcessingFeedback(NLP_PROCESSING_STEPS);
      let response: Response;
      try {
        response = await requestNlp(nlpApiUrl, '/api/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction_id: transactionIdRef.current }),
          token: tokenRef.current,
        });
      } catch (e) {
        if (e instanceof NlpRequestError && e.status === 401) {
          await logout();
          updateStatus('idle');
          endProcessingFeedback();
          setFeedback('Session expirée. Veuillez vous reconnecter.');
          speakFeedback('Votre session a expiré. Veuillez vous reconnecter.');
          return;
        }
        throw e;
      }
      const result = await response.json().catch(() => ({}));
      endProcessingFeedback();

      // UX Fix #11: L'utilisateur a annulé pendant la confirmation → ne pas lancer l'USSD
      if (epoch !== cancelEpochRef.current) {
        console.log('🛑 [NLP] Confirmation ignorée : annulée par l\'utilisateur');
        return;
      }

      // ADR-0023 : /api/confirm tient une comptabilité SIMULÉE côté NLP (cache en mémoire, solde
      // fictif, modem mock). La vérité d'une opération est l'USSD sur la SIM de l'utilisateur, avec
      // son PIN. Si cette étape échoue (transaction expirée côté serveur, « solde insuffisant »
      // fictif, redémarrage de l'instance…), on poursuit avec la demande comprise localement.
      // Les 401 restent bloquants (gérés plus haut).
      const local = parsedIntentRef.current;
      let intent: string | undefined;
      let data: any;
      if (!response.ok || !result?.success) {
        console.warn(
          '⚠️ [NLP] /api/confirm a échoué, poursuite avec la demande locale :',
          result?.detail || result?.message || `HTTP ${response.status}`
        );
        if (!local?.intent) {
          updateStatus('error');
          const msg = "Je n'ai plus la demande à confirmer. Redites-la, s'il vous plaît.";
          setFeedback(msg);
          speakFeedback(msg);
          setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 8000);
          return;
        }
        intent = local.intent;
        data = {
          amount: local.amount ?? local.data?.amount,
          recipient: local.recipient ?? local.data?.recipient,
        };
      } else {
        intent = result.intent || local?.intent;
        data = result.data || result;
      }
      // Le contact choisi (homonymes) l'emporte sur le nom brut : c'est son numéro qui part en USSD.
      if (chosenRecipientRef.current?.phone) {
        data = { ...data, recipient: chosenRecipientRef.current.phone };
      }
      const ussdRes = await triggerUSSD(intent as string, data);
      if (ussdRes.success) {
        updateStatus('success');
        setFeedback(ussdRes.message);
        speakFeedback(ussdRes.message);
        // UX Fix #13: Délai plus long pour lire le message
        setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
      } else if (!(ussdRes as any).isAwaiting) {
        updateStatus('error');
        setFeedback(ussdRes.message || 'Échec de la transaction');
        // UX Fix #13: Délai plus long pour lire le message
        setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 8000);
      }
    } catch (e) {
      endProcessingFeedback();
      updateStatus('error');
      const msg =
        e instanceof NlpRequestError
          ? e.message
          : "La confirmation n'a pas abouti. Veuillez réessayer.";
      setFeedback(msg);
      speakFeedback(msg);
      setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 5000);
    }
  }, [nlpApiUrl, parsedIntent, triggerUSSD, updateStatus, beginProcessingFeedback, endProcessingFeedback]);

  const cancelAction = useCallback(async () => {
    cancelEpochRef.current += 1;
    await stopSpeaking();
    endProcessingFeedback();
    autoRetryRef.current = 0;
    biometricModeRef.current = false;
    biometricVerifiedRef.current = false;
    pendingAfterBiometricRef.current = null;
    if (biometricTimerRef.current) {
      clearTimeout(biometricTimerRef.current);
      biometricTimerRef.current = null;
    }
    setParsedIntent(null);
    parsedIntentRef.current = null;
    chosenRecipientRef.current = null;
    ambiguityContextRef.current = null;
    setAmbiguityContacts(null);
    ambiguityContactsRef.current = null;
    setShowPinModal(false);
    try {
      const { cancelActiveTransaction } = await import('../services/ussd_engine/MoMoTransactionEngine');
      const res = cancelActiveTransaction();
      if (res.cancelled) {
        updateStatus('success');
        setFeedback(res.message);
        await speakFeedback(res.message);
        setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
      } else {
        updateStatus('idle');
        setFeedback('Action annulée');
      }
    } catch (e) {
      console.warn('⚠️ [NLP] Annulation moteur impossible:', e);
      updateStatus('idle');
      setFeedback('Action annulée');
    }
  }, [updateStatus, endProcessingFeedback, stopSpeaking]);

  const closeAmbiguityModal = useCallback(() => {
    setAmbiguityContacts(null);
  }, []);

  const resolveAmbiguity = useCallback(async (contact: { name: string; phone: string }) => {
    const ctx = ambiguityContextRef.current;
    if (!ctx) return;
    await stopSpeaking(); // l'utilisateur a choisi : inutile de finir d'énumérer
    closeAmbiguityModal(); // Fermer la modale sans annuler
    updateStatus('processing');
    if (ctx.beforeConfirmation) {
      // Homonyme choisi avant la question : on confirme maintenant la bonne personne.
      ambiguityContextRef.current = null;
      await askConfirmation(ctx.intent, Number(ctx.data?.amount), String(ctx.data?.recipient || contact.name), contact);
      return;
    }
    beginProcessingFeedback(USSD_PROCESSING_STEPS);
    const ussdRes = await triggerUSSD(ctx.intent, { ...ctx.data, recipient: contact.phone });
    endProcessingFeedback();
    if (ussdRes.success) {
      updateStatus('success');
      setFeedback(ussdRes.message);
      speakFeedback(ussdRes.message);
      setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
    } else if (!(ussdRes as any).isAwaiting) {
      updateStatus('error');
      setFeedback(ussdRes.message || 'Échec de la transaction');
      speakFeedback(ussdRes.message);
      setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 8000);
    }
  }, [closeAmbiguityModal, triggerUSSD, updateStatus, beginProcessingFeedback, endProcessingFeedback, speakFeedback]);

  const executeTransferWithPin = useCallback(async (pin: string) => {
    if (!pinContext) return;
    const pinHolder = { value: pin };
    try {
      updateStatus('processing');
      beginProcessingFeedback(USSD_PROCESSING_STEPS);
      const { MoMoTransactionEngine } = await import('../services/ussd_engine/MoMoTransactionEngine');
      const engine = new MoMoTransactionEngine();

      if (pinContext.data?.mode === 'balance') {
        const res = await engine.checkBalanceWithPin(pinHolder.value);
        wipeSecret(pinHolder);
        endProcessingFeedback();
        setShowPinModal(false);
        updateStatus(res.status === 'success' ? 'success' : 'error');
        setFeedback(res.message);
        speakFeedback(res.message);
        setTimeout(() => {
          if (statusRef.current === 'success' || statusRef.current === 'error') updateStatus('idle');
        }, 8000);
        return;
      }

      const res = await engine.confirmWithPin(pinHolder.value, {
        phone: pinContext.data?.phone,
        amount: pinContext.data?.amount,
      });
      wipeSecret(pinHolder);
      endProcessingFeedback();
      setShowPinModal(false);
      if (res.status === 'success') {
        updateStatus('success');
        setFeedback(res.message);
        speakFeedback(res.message);
        setTimeout(() => { if (statusRef.current === 'success') updateStatus('idle'); }, 8000);
      } else {
        updateStatus('error');
        setFeedback(res.message);
        speakFeedback(res.message);
        setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 8000);
      }
    } catch (e) {
      wipeSecret(pinHolder);
      endProcessingFeedback();
      updateStatus('error');
      setFeedback("Le transfert n'a pas pu être lancé. Votre argent n'a pas été débité. Veuillez réessayer.");
      setTimeout(() => { if (statusRef.current === 'error') updateStatus('idle'); }, 5000);
    }
  }, [pinContext, updateStatus, beginProcessingFeedback, endProcessingFeedback]);

  return {
    status, transcript, feedback, parsedIntent, isListening, isSpeaking, ambiguityContacts, ambiguityQuery, showPinModal, pinPrompt,
    startListening, stopListening, confirmAction, cancelAction,
    resolveAmbiguity, closeAmbiguityModal, executeTransferWithPin, cancelPinModal: cancelAction
  };
}
