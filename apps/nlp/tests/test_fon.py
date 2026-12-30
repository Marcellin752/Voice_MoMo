"""
Fon : seul le solde est reconnu, tout le reste fait répéter ; le parcours français ne change pas.
La transcription est simulée (le modèle n'est pas dans le dépôt).
Phrases : corpus JML-fon-speech-v1, J'aime Ma Langue, CC-BY-4.0 (numéros retirés).
"""

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent.parent))

import app.main as main  # noqa: E402
from app.auth import JWTManager  # noqa: E402
from app.fon_asr import FonAudioError, FonUnavailable, decode_audio, transcribe_fon  # noqa: E402
from app.fon_intent import detect_fon_intent  # noqa: E402
from app.models import Intent  # noqa: E402

client = TestClient(main.app)
AUDIO = (Path(__file__).parent / "test_audio.wav").read_bytes()

BALANCE = [
    "Un jló ná kpɔ́n kwɛ́ ce é ɖo mobile money jí ɔ́ din tlóló, nɛ̌ na bló gbɔn ?",
    "Un já kpɔ́n kwɛ́ nabí é ɖo momo ce jí ɔ́ din, nɛ̌ na bló gbɔn ?",
    "Akwɛ́ nabí wɛ ɖo alǒkan ɔ́ jí din?",
    "Nɛ̌ un ka ná a sixú kpɔ́n kwɛ́ ce gbɔn ?",
    "Nɛ̌ wɛ un ká ná sixú kpɔ́n ée e nyí solde ce bo kpo ɔ́ ?",
    "Kpɔ́n akwε nabí e ɖo alǒkan ce jí",  # epsilon grec
]
NOT_BALANCE = [
    "Sɛ́ caki atɔ́ɔ́n dó Saturnin nú mì",  # transfert
    "Un jló ná sɛ́ caki kanɖé gban atɔ́ɔ́n sɛ́dó nɔví ce, numéro ɔ́ ɖíe, mi kpɔ́n xá mì.",
    "Sɛ́ akwɛ́ kpɔ́nwun tántɔn ɖó Flora ɖo alǒkanmaɖósíké tɔn jí.",
    "Sǎ kwɛ́ kpɔ́n tonton dó Flora ɖo alǒkan élɔ jí",  # « sɛ́ » mal transcrit
    "Akwɛ́ nabí wɛ",  # « c'est combien ? » sans rapport avec le compte
    "Ɖo fínɛ́ ɔ́ un mɔ nyɔ̌nuví ɖokpó é hɛn alǒkan ɖokpó kpódó kwɛ́ kpó.",
    "",
]


@pytest.fixture
def post(monkeypatch):
    monkeypatch.setattr(main.executor.backend, "base_url", "")
    headers = {"Authorization": f"Bearer {JWTManager.encode_token('fon-user')}"}

    def _post(heard=None, language="fon", auth=True):
        def fake(_audio):
            if isinstance(heard, Exception):
                raise heard
            return heard, 0.9

        monkeypatch.setattr(main, "transcribe_fon", fake)
        return client.post(
            "/api/voice-command",
            files={"audio_file": ("audio.wav", AUDIO, "audio/wav")},
            data={"language": language} if language else {},
            headers=headers if auth else {},
        )

    return _post


@pytest.mark.parametrize("text", BALANCE)
def test_balance_is_recognised(text):
    assert detect_fon_intent(text) == Intent.BALANCE


@pytest.mark.parametrize("text", NOT_BALANCE)
def test_everything_else_is_unknown(text):
    assert detect_fon_intent(text) == Intent.UNKNOWN


def test_balance_request_matches_the_app_contract(post):
    body = post(BALANCE[0]).json()
    assert body["success"] is True
    assert body["intent"] == "balance"
    assert body["requires_confirmation"] is False
    assert body["needs_confirmation"] is False
    assert body["language"] == "fon"
    assert not any(c.isdigit() for c in body["message"])  # aucun solde inventé


@pytest.mark.parametrize("heard", [NOT_BALANCE[0], "", FonAudioError("audio trop court")])
def test_not_understood_starts_nothing(post, heard):
    res = post(heard)
    body = res.json()
    assert res.status_code == 200
    assert body["success"] is False
    assert body["intent"] == "unknown"
    assert body["transaction_id"] is None
    assert body["message"] == main.FON_NOT_UNDERSTOOD


def test_missing_model_is_an_explicit_error(post):
    assert post(FonUnavailable("x")).status_code == 503


def test_unconfigured_model_raises(monkeypatch):
    pytest.importorskip("numpy")
    import app.fon_asr as fon_asr

    monkeypatch.setattr(fon_asr, "_engine", None)
    monkeypatch.delenv("FON_ASR_MODEL_DIR", raising=False)
    monkeypatch.setattr(fon_asr, "decode_audio", lambda _b: [0.0])
    with pytest.raises(FonUnavailable):
        transcribe_fon(AUDIO)


def test_unreadable_audio_is_rejected():
    pytest.importorskip("numpy")
    with pytest.raises(FonAudioError):
        decode_audio(b"pas de l'audio")


def test_token_is_required(post):
    assert post(BALANCE[0], auth=False).status_code == 401


def test_unknown_language_is_rejected(post):
    assert post(BALANCE[0], language="yo").status_code == 422


@pytest.mark.parametrize("language", [None, "fr"])
def test_french_still_goes_to_gemini(post, monkeypatch, language):
    calls = []

    class FakeGemini:
        def process_voice_command(self, audio_bytes, audio_format):
            calls.append(audio_format)
            return {"success": False, "error": "stop"}

    monkeypatch.setattr(main, "get_voice_service", lambda: FakeGemini())
    res = post(AssertionError("le fon ne doit pas être appelé"), language=language)
    assert res.status_code == 200
    assert calls == ["wav"]
