#!/usr/bin/env python3
"""
Teste des enregistrements en fon sans l'application (ne lance aucune opération).

    FON_ASR_MODEL_DIR=<modèle> venv/bin/python scripts/fon_check.py <dossier>

Fichiers dont le nom commence par « solde » : une demande de solde est attendue.
Tous les autres (transfert, oui, bruit…) : l'application doit faire répéter.
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.fon_asr import FonAudioError, transcribe_fon  # noqa: E402
from app.fon_intent import detect_fon_intent  # noqa: E402

if len(sys.argv) != 2 or not Path(sys.argv[1]).is_dir():
    sys.exit(__doc__)
files = sorted(p for p in Path(sys.argv[1]).iterdir() if p.is_file() and not p.name.startswith("."))
score = {"solde": [0, 0], "autre": [0, 0]}
for path in files:
    start = time.perf_counter()
    try:
        text, confidence = transcribe_fon(path.read_bytes())
    except FonAudioError as e:
        text, confidence = f"({e})", 0.0
    group = "solde" if path.name.lower().startswith("solde") else "autre"
    is_balance = detect_fon_intent(text).value == "balance"
    ok = is_balance == (group == "solde")
    score[group][0] += ok
    score[group][1] += 1
    print(f"{'OK  ' if ok else 'RATÉ'} {path.name}  [{'solde' if is_balance else 'faire répéter'}]"
          f"  confiance {confidence:.2f}  {time.perf_counter() - start:.1f}s\n      {text}")
for group, label in (("solde", "Demandes de solde comprises"), ("autre", "Autres phrases bien écartées")):
    good, total = score[group]
    if total:
        print(f"{label} : {good}/{total} ({good / total:.0%})")
