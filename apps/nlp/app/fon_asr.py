"""
Reconnaissance vocale du fon avec finanfa v6 (Whisper-small, CTranslate2, processeur seul).

Optionnel : sans FON_ASR_MODEL_DIR ou sans requirements-fon.txt, le fon est indisponible et
le parcours français ne change pas. Le modèle est chargé au premier appel puis réutilisé.
"""
import logging
import math
import os
import subprocess
import tempfile
import threading
from pathlib import Path

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
MAX_SECONDS = 30  # fenêtre de Whisper
MIN_SECONDS = 0.3

_lock = threading.Lock()
_engine = None


class FonUnavailable(RuntimeError):
    """Modèle ou bibliothèques absents."""


class FonAudioError(ValueError):
    """Audio illisible ou trop court."""


def decode_audio(audio_bytes: bytes):
    """N'importe quel format lu par ffmpeg → tableau float32 mono 16 kHz (30 s au plus)."""
    import numpy as np

    # Fichier temporaire : certains formats (mp4/m4a) ne se lisent pas depuis un flux.
    with tempfile.NamedTemporaryFile() as f:
        f.write(audio_bytes)
        f.flush()
        try:
            out = subprocess.run(
                ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", f.name, "-t", str(MAX_SECONDS),
                 "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "-"],
                capture_output=True, check=True, timeout=20,
            ).stdout
        except FileNotFoundError as e:
            raise FonUnavailable("ffmpeg introuvable") from e
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
            raise FonAudioError("audio illisible") from e
    audio = np.frombuffer(out, dtype=np.int16).astype(np.float32) / 32768
    if len(audio) < MIN_SECONDS * SAMPLE_RATE:
        raise FonAudioError("audio trop court")
    return audio


def _load():
    model_dir = os.getenv("FON_ASR_MODEL_DIR", "").strip()
    if not model_dir or not (Path(model_dir) / "model.bin").is_file():
        raise FonUnavailable("FON_ASR_MODEL_DIR absent ou incomplet")
    try:
        import ctranslate2
        from transformers import WhisperFeatureExtractor, WhisperTokenizerFast
    except ImportError as e:
        raise FonUnavailable("requirements-fon.txt non installé") from e
    features = WhisperFeatureExtractor.from_pretrained(model_dir, local_files_only=True)
    tokenizer = WhisperTokenizerFast.from_pretrained(model_dir, local_files_only=True)
    # 4 fils : mesuré plus rapide que 6 à 16 (2,1 s contre 3,1 s sur un i5-1240P).
    model = ctranslate2.models.Whisper(
        model_dir, device="cpu", compute_type="int8", intra_threads=min(4, os.cpu_count() or 1)
    )
    # Le modèle a été entraîné avec le jeton de langue « fr » : Whisper n'a pas de jeton fon.
    prompt = tokenizer.convert_tokens_to_ids(
        ["<|startoftranscript|>", "<|fr|>", "<|transcribe|>", "<|notimestamps|>"]
    )
    logger.info("Modèle fon chargé")
    return features, tokenizer, model, prompt


def transcribe_fon(audio_bytes: bytes) -> tuple[str, float]:
    """Retourne (transcription, confiance entre 0 et 1). Bloquant : à appeler hors de la boucle asyncio."""
    global _engine
    audio = decode_audio(audio_bytes)
    with _lock:  # une transcription à la fois : chacune occupe déjà plusieurs cœurs
        if _engine is None:
            _engine = _load()
        import ctranslate2

        features, tokenizer, model, prompt = _engine
        x = features([audio], sampling_rate=SAMPLE_RATE, return_tensors="np").input_features.astype("float32")
        result = model.generate(
            ctranslate2.StorageView.from_array(x), [prompt], beam_size=1, max_length=200, return_scores=True
        )[0]
    text = tokenizer.decode(result.sequences_ids[0], skip_special_tokens=True).strip()
    return text, round(math.exp(min(0.0, result.scores[0])), 3)
