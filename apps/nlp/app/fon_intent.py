"""
Compréhension des commandes en fon : le SOLDE uniquement.

Volontairement strict : tout ce qui n'est pas clairement une demande de solde est « unknown »
et l'utilisateur répète. Aucun transfert ne peut sortir d'ici (montants et numéros mal
reconnus, voir docs/nlp/EVALUATION_MODELES_FON.md).
"""
import re
import unicodedata

from app.models import Intent

# Formes sans tons (voir normalize_fon).
_MONEY = re.compile(r"\ba?kwɛ\b")                       # argent
_HOW_MUCH = re.compile(r"\b(nabi|sɔxa)\b")              # combien
_LOOK = re.compile(r"\b(kpɔn|tunwun)\b")                # regarder, savoir
_ACCOUNT = re.compile(r"\b(alokan\w*|compte|momo|mobile|numero)\b")  # téléphone, compte, numéro
_MINE = re.compile(r"\bce\b")                           # mon / ma
_SOLDE = re.compile(r"\bsolde\b")
# Envoi, dépôt ou montant : jamais un solde.
_SEND = re.compile(r"\b(sɛ|sɛdo|caki|mille|transfert|depot|retrait)\b")
_TO_SOMEONE = re.compile(r"\bdo\b")                     # « dó Flora » (à ne pas confondre avec ɖo)


def normalize_fon(text: str) -> str:
    """Minuscules, sans tons ni ponctuation ; unifie l'epsilon grec et le ɛ fon."""
    text = unicodedata.normalize("NFD", text.lower().replace("ε", "ɛ"))
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    return " ".join(re.sub(r"[^\w\s]", " ", text).split())


def detect_fon_intent(text: str) -> Intent:
    t = normalize_fon(text)
    if _SEND.search(t):
        return Intent.UNKNOWN
    if _SOLDE.search(t):
        return Intent.BALANCE
    account, money, mine = _ACCOUNT.search(t), _MONEY.search(t), _MINE.search(t)
    if _HOW_MUCH.search(t) and (account or (money and mine)):
        return Intent.BALANCE
    if money and _LOOK.search(t) and (account or mine) and not _TO_SOMEONE.search(t):
        return Intent.BALANCE
    return Intent.UNKNOWN
