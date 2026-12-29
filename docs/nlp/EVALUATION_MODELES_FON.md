# Évaluation de deux modèles de reconnaissance vocale en fon

Test réalisé le 29 décembre 2026 pour choisir le modèle qui transcrit les commandes en fon de Voice MoMo.

## 1. Modèles testés

| | finanfa v6 | mms-300m |
|---|---|---|
| Dépôt Hugging Face | `finanfa-tech/finanfa-fon-asr-v6` | `Professor/mms-300m-fongbe` |
| Type | Whisper-small, CTranslate2 int8 | MMS 300M, CTC |
| Taille | 248 Mo | 1,26 Go |
| Licence | CC-BY-SA-4.0 : usage commercial autorisé sous conditions | CC-BY-NC : usage commercial interdit |

## 2. Conditions du test

- **Enregistrements** : 110 commandes en fon (77 transferts, 33 soldes), 89 voix.
- **Source** : corpus `JaimeMaLangue/JML-fon-speech-v1` (J'aime Ma Langue), licence CC-BY-4.0, attribution obligatoire.
- **Machine** : PC portable, Intel Core i5-1240P, sans carte graphique, 8 threads.
- **Comparaison des textes** : sans les accents de ton ni la ponctuation.
- **Demande reconnue** : solde ou transfert, détecté par des mots-clés simples dans la transcription.
- **Montant** : évalué sur les 74 transferts dont le texte de référence contient un montant repérable.

## 3. Résultats

| Mesure | finanfa v6 | mms-300m |
|---|---|---|
| Demande de solde reconnue | **27 / 33 (82 %)** | 18 / 33 (55 %) |
| Demande de transfert reconnue | **57 / 77 (74 %)** | 21 / 77 (27 %) |
| Transfert pris pour un solde | **0** | 1 |
| Solde pris pour un transfert | 0 | 0 |
| Montant exact | **57 / 74 (77 %)** | 13 / 74 (18 %) |
| Montant non trouvé | **15 / 74** | 59 / 74 |
| Montant faux | 2 / 74 | 2 / 74 |
| Mots faux (WER) | **21,7 %** | 67,9 % |
| Lettres fausses (CER) | **13,4 %** | 28,7 % |
| Temps médian par commande | **3,75 s** | 4,34 s |
| Temps maximal | **4,33 s** | 6,75 s |

### Montants faux

Ce sont les erreurs les plus graves : un montant est compris, mais ce n'est pas le bon.

| Modèle | Montant dit | Montant transcrit |
|---|---|---|
| finanfa v6 | caki kanɖe gban atɔɔn | caki kanɖe gban |
| finanfa v6 | caki ko atɔɔn | caki ko atɔɔn atɔn |
| mms-300m | caki atɔɔn | caki atɔn |
| mms-300m | caki atɔɔn | caki atɔn |

« atɔɔn » (5) et « atɔn » (3) se ressemblent beaucoup : mms-300m les a confondus deux fois.

## 4. Limites

- finanfa v6 a été entraîné en partie sur le même corpus. Certains enregistrements du test lui sont peut-être déjà connus : ses résultats réels peuvent être moins bons, et l'écart avec mms-300m plus petit.
- La détection par mots-clés pénalise mms-300m, qui coupe souvent mal les mots. Son taux de lettres fausses, calculé sans les espaces, reste toutefois deux fois plus élevé.
- L'échantillon est petit, surtout pour le solde (33 commandes), et contient surtout de la parole lue.
- Rien n'a été testé sur un téléphone, sur le serveur Render, ni volontairement dans le bruit.

## 5. Modèle choisi

**Le modèle choisi est finanfa v6 (`finanfa-tech/finanfa-fon-asr-v6`).**

Raisons :

1. Il est plus précis sur la demande, le montant et la transcription.
2. Il est plus rapide et cinq fois plus léger.
3. Sa licence permet un usage commercial, contrairement à celle de mms-300m.

Usage recommandé :

- **Solde en fon** : oui, à confirmer par le test du 31 décembre 2026 avec de vraies personnes. Le résultat actuel (82 %) est sous le seuil proposé de 90 %.
- **Transfert en fon** : pas encore. Avec 2 montants faux sur 74, le transfert reste en français.
- **Précaution** : la fiche du modèle déconseille de l'utiliser seul pour des opérations financières. Une demande non comprise doit être répétée, sans lancer d'opération.
