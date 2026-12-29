"""
Le service NLP n'exécute aucune opération : c'est le téléphone (USSD sur la SIM) qui le fait.

Couvre (TODO T-007, T-016) :
  * sans backend d'exécution, aucune réponse n'annonce une opération comme faite ;
  * aucun solde fictif ne bloque un transfert ni n'est annoncé comme le vrai solde ;
  * /ai/parse exige un JWT valide.
"""

import re
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.action_executor import ActionExecutor  # noqa: E402
from app.auth import JWTManager  # noqa: E402
from app.fallback import parse_with_fallback  # noqa: E402
from app.main import app, service  # noqa: E402
from app.models import Intent  # noqa: E402

client = TestClient(app)

DONE_WORDING = re.compile(r"réussi|effectué|accepté|autorisé|confirmée? par", re.IGNORECASE)

OPERATIONS = [
    (Intent.TRANSFER, {"amount": 5000, "recipient": "Jean"}),
    (Intent.DEPOSIT, {"amount": 5000, "recipient": "Jean"}),
    (Intent.DEPOSIT, {"amount": 5000}),
    (Intent.WITHDRAW, {"amount": 5000}),
    (Intent.WITHDRAW_GAB, {"amount": 5000}),
    (Intent.RECHARGE, {"amount": 5000}),
    (Intent.INTERNET_DAY, {"amount": 5000}),
    (Intent.GOPACK_WEEK, {"amount": 5000}),
    (Intent.BILL_PAYMENT, {"amount": 5000, "service_type": "SBEE"}),
]


@pytest.fixture
def executor(monkeypatch):
    ex = ActionExecutor()
    monkeypatch.setattr(ex.backend, "base_url", "")  # aucun backend d'exécution
    return ex


@pytest.mark.parametrize("intent,params", OPERATIONS)
def test_operation_is_never_announced_as_done(executor, intent, params):
    result = executor.execute(user_id="u1", intent=intent, needs_confirmation=False, **params)

    assert result.success is True  # contrat avec l'app : elle lance l'USSD sur success
    assert not DONE_WORDING.search(result.message), result.message
    assert result.data["executed"] is False
    assert result.data["amount"] == 5000


def test_confirmed_transfer_is_never_announced_as_done(executor):
    asked = executor.execute(
        user_id="u1", intent=Intent.TRANSFER, amount=5000, recipient="Jean", needs_confirmation=True
    )
    result = executor.confirm_action(asked.transaction_id, "u1")

    assert result.success is True
    assert result.intent == "transfer"
    assert result.data["recipient"] == "Jean"
    assert result.data["executed"] is False
    assert not DONE_WORDING.search(result.message), result.message


def test_unreachable_backend_is_never_announced_as_done(executor, monkeypatch):
    monkeypatch.setattr(executor.backend, "base_url", "http://backend.invalid")

    def _down(**_kwargs):
        raise ConnectionError("down")

    monkeypatch.setattr(executor.backend, "run", _down)
    result = executor.execute(user_id="u1", intent=Intent.TRANSFER, amount=5000, recipient="Jean")

    assert result.data["executed"] is False
    assert not DONE_WORDING.search(result.message), result.message


def test_transfer_above_former_fake_balance_can_be_confirmed(executor):
    result = executor.execute(
        user_id="u1", intent=Intent.TRANSFER, amount=200000, recipient="Jean", needs_confirmation=True
    )

    assert result.success is True
    assert result.requires_confirmation is True
    assert result.transaction_id


def test_operations_do_not_change_shared_balance(executor):
    before = executor.users_db["default"]["balance"]
    for intent, params in OPERATIONS:
        executor.execute(user_id="u1", intent=intent, needs_confirmation=False, **params)
    assert executor.users_db["default"]["balance"] == before


def test_fallback_parser_does_not_announce_a_balance():
    result = parse_with_fallback("Quel est mon solde ?")

    assert result.intent == Intent.BALANCE
    assert not re.search(r"\d", result.confirmation_message or "")


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer invalide"}])
def test_ai_parse_requires_a_valid_token(headers):
    assert client.post("/ai/parse", json={"text": "solde"}, headers=headers).status_code == 401


def test_ai_parse_works_with_a_valid_token(monkeypatch):
    async def _parse(text):
        return parse_with_fallback(text)

    monkeypatch.setattr(service, "parse", _parse)
    token = JWTManager.encode_token("u1")
    response = client.post(
        "/ai/parse", json={"text": "solde"}, headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == 200
    assert response.json()["intent"] == "balance"
