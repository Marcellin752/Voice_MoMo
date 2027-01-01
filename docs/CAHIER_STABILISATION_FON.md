# Cahier des charges : stabilisation et voix en fon

Date : 29/12/2026. Échéance : dimanche 03/01/2027. Budget : aucun.

Laurince s'occupe du backend, de l'application mobile et des intégrations. Marcelin s'occupe de l'IA et du service NLP.

Le cahier des charges général reste `CAHIER_DES_CHARGES.md`, et les tâches sont suivies dans `TODO.md` (numéros `T-nnn`).

## 1. Objectif

Le 3 janvier, nous voulons une version de démonstration dans laquelle les défauts les plus dangereux sur l'argent et les comptes sont corrigés, et où l'on peut consulter son solde et faire un transfert en français ou en fon.

Elle ne sera pas prête pour le grand public, faute de temps pour la faire essayer par des personnes qui ne lisent pas.

On ne fait pas pour l'instant : dépôt, retrait, recharge, factures et forfaits en fon, autres langues, refonte du code, suppression du backend v1, signature de l'APK, entraînement d'un modèle.

## 2. Stabilisation

| N° | Qui | Problème | Travail | C'est réglé quand |
|---|---|---|---|---|
| S1 | Laurince | Render est déjà en ligne. Si `SHOW_OTP_WHEN_SMS_FAILS=true` y est resté, le code s'affiche quand le SMS échoue, et quiconque connaît un numéro peut se connecter à ce compte (T-001). | Retirer la variable sur Render. En local, utiliser `ALLOW_DEV_OTP=true`. | La variable n'est plus sur Render. |
| S2 | Laurince | La consultation du solde compose `*880*4*PIN#` et l'application Android écrit ce code dans les journaux. Le PIN MoMo y est lisible (T-003). | Retirer les codes USSD des journaux. | `adb logcat` ne montre ni PIN ni code pendant une consultation. |
| S3 | Laurince | Après 45 s sans SMS, l'application dit que l'argent n'a probablement pas été envoyé et propose de réessayer. S'il est parti, l'utilisateur l'envoie deux fois (T-031). | Afficher un état « inconnu » et demander de vérifier le solde avant de recommencer. | Après un délai dépassé, ni « succès » ni « réessayez ». Un test le vérifie. |
| S4 | Laurince | Les essais de connexion sont illimités. On peut deviner un code OTP ou un PIN à 4 chiffres (T-005). | Limiter les essais avec `express-rate-limit`, déjà installé. | Le serveur répond 429 au-delà du seuil. Un test le vérifie. |
| S5 | Laurince | La CI publie l'APK sans lancer les tests (T-010). | Lancer les tests backend, NLP et mobile avant la construction. | Un test en échec bloque la publication. |
| S6 | Marcelin | Quand le backend échoue ou manque, le service voix peut annoncer « réussi » sur une réponse simulée (T-007). | Ne jamais présenter une simulation ou un échec comme une réussite. | Un test couvre chaque cas. |
| S7 | Marcelin | `/ai/parse` répond sans authentification. N'importe qui peut consommer le quota Gemini (T-016). | Exiger le jeton. | Sans jeton, la réponse est 401. |

La clé Gemini peut attendre, et Marcelin la remplacera quand il voudra. Avant une correction d'octobre, une erreur de connexion pouvait l'écrire dans les journaux de Render. Toute personne ayant accès à ces journaux pourrait encore s'en servir.

Après le 3 janvier : garder l'historique des transferts lancés (T-032) et relier le SMS de confirmation au bon transfert (T-033). D'ici là, on teste avec de petits montants.

## 3. Voix en fon

### 3.1 Comprendre (Marcelin)

Marcelin choisit le modèle et la méthode. [`esacodeorg/reco-fon`](https://huggingface.co/esacodeorg/reco-fon) peut servir de point de départ (licence CC-BY-SA 4.0, 16 % de mots faux selon son auteur, non vérifié). La licence du modèle retenu doit permettre un usage commercial.

Le service reconnaît `balance`, `transfer`, `confirm` et `cancel`, et répond `unknown` pour le reste. S'il doute d'un montant, il le redemande.

### 3.2 Essai du 31/12

Au moins trois personnes disent au moins 30 commandes d'argent en fon. Ces enregistrements servent à mesurer le modèle, pas à l'entraîner.

Seuils proposés, à confirmer avant l'essai :

- au moins 27 intentions justes sur 30 ;
- aucun montant faux accepté (un « pas compris » est toléré) ;
- aucune confusion entre « oui » et « non ».

Si ces seuils ne sont pas atteints, la démonstration se fait en français. Le fon est alors montré à part, sans lancer d'USSD.

### 3.3 Parler (Laurince et un locuteur natif)

L'application parle en rejouant des phrases enregistrées en fon.

Les montants restent libres, de 100 à 500 000 FCFA comme aujourd'hui. On enregistre les éléments des nombres, puis l'application les assemble selon des règles établies avec le locuteur natif et vérifiées par des tests.

Le nom du destinataire est lu par la synthèse vocale actuelle. Le modèle `facebook/mms-tts-fon` est exclu car sa licence interdit l'usage commercial.

### 3.4 Essais en local

Chacun teste sur son PC (voir `LAUNCH_GUIDE.md`), avec sa propre clé Gemini gratuite si besoin. Rien n'est déployé pendant ces cinq jours. Pour les essais USSD, le téléphone et le PC sont sur le même Wi-Fi. Si le modèle fon ne répond pas, l'application le dit à l'utilisateur. Une démonstration en ligne sera décidée à part.

## 4. Échanges entre l'application et le service voix

On garde `POST /api/voice-command` (jeton JWT, champ `audio_file`) et la réponse actuelle. On ajoute un champ de formulaire `language`, qui vaut `fr` par défaut ou `fon`. La réponse le reprend.

```json
{
  "language": "fon",
  "intent": "transfer",
  "amount": 500,
  "currency": "XOF",
  "recipient": "nom entendu ou null",
  "needs_confirmation": true,
  "understood_text": "texte fon transcrit",
  "success": true,
  "message": "texte français pour l'affichage"
}
```

En fon, l'application choisit la phrase à rejouer d'après `intent`, `amount` et `success`, sans lire `message`. Une erreur renvoie `{ "error": "...", "intent": "unknown" }` avec un code HTTP d'erreur, 503 si le service fon est indisponible. Sans le champ `language`, tout fonctionne comme aujourd'hui.

## 5. Règles de sécurité

- Avant tout transfert, l'application répète le montant et le destinataire et attend un « oui ».
- Un transfert n'est jamais relancé automatiquement.
- Un résultat inconnu ne compte pas comme une réussite.
- Le PIN se tape au clavier.
- Les journaux ne contiennent ni PIN, ni code, ni numéro, ni SMS.
- Les codes USSD, les bornes de montant et les seuils de recherche des contacts ne changent pas.
- On enregistre une voix avec l'accord de la personne. Ces fichiers ne vont pas dans le dépôt, qui est public.

## 6. Calendrier

| Jour | Laurince | Marcelin |
|---|---|---|
| Mar 29/12 | Format des échanges, S1, S2 | Format des échanges, choix du modèle |
| Mer 30/12 | S3, S4, liste des phrases et des nombres | S6, S7, première transcription, collecte des 30 commandes |
| Jeu 31/12 | S5, choix de la langue | Intention et montant, essai et décision |
| Ven 01/01 | Enregistrements, assemblage des nombres | Branchement dans le service NLP |
| Sam 02/01 | Intégration, essai sur téléphone MTN, gel du code le soir | Intégration, corrections |
| Dim 03/01 | Répétition, corrections bloquantes seulement | Répétition, corrections bloquantes seulement |

Si le temps manque, on abandonne d'abord le transfert en fon, puis le solde en fon. La stabilisation passe avant.

## 7. Terminé quand

- [ ] S1 à S7 sont réglés et la CI passe.
- [ ] Le solde et un transfert de 100 FCFA fonctionnent en français sur un téléphone avec une SIM MTN.
- [ ] Le même parcours fonctionne en fon, si l'essai du 31/12 a réussi.

## 8. À réunir dès maintenant

- Un locuteur natif du fon pour les phrases et les nombres, et trois voix pour l'essai.
- Un téléphone Android avec une SIM MTN et un peu de solde.
- L'accès au tableau de bord Render.

## 9. À approuver

Valider ce document autorise l'ajout du champ `language`, la limite d'essais de connexion (S4) et le nouveau message après un délai dépassé (S3).
