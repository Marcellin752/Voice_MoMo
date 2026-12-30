from fastapi import FastAPI, UploadFile, File, Form, Body, Depends, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
import logging
import json
from typing import Literal, Optional
import io

from app.models import Intent, ParseCommandRequest, ParseCommandResponse, ParseMetadata, ContactsSyncRequest
from app.service import CommandParserService
from app.fon_asr import FonAudioError, FonUnavailable, transcribe_fon
from app.fon_intent import detect_fon_intent
from app.entity_normalizer import normalize_parsed_entities
from app.gemini_rest_service import get_voice_service
from app.action_executor import get_action_executor
from app.transaction_cache import get_transaction_cache
from app.auth import extract_user_from_request, require_test_endpoints, JWTManager
from app.config import settings
from app.rate_limiter import rate_limit_middleware

logger = logging.getLogger(__name__)

app = FastAPI(
    title="🎙️ VoiceMomo NLP API",
    version="0.2.0",
    description="""
    ### Backend d'IA vocale pour Mobile Money
    
    Plateforme complète de traitement de commandes vocales en français avec:
    - ✅ Reconnaissance vocale (STT) via Gemini 2.0 Flash
    - ✅ Compréhension du langage naturel (NLP)
    - ✅ Synthèse vocale (TTS) 
    - ✅ Gestion d'actions avec confirmation
    - ✅ Authentification JWT
    - ✅ Rate limiting & monitoring
    
    ### Flux typique:
    1. Frontend upload audio = POST /api/voice-command  
    2. Backend analyse intent/entities
    3. Si confirmation nécessaire → attente utilisateur
    4. Frontend envoie confirmation = POST /api/confirm
    5. Action exécutée & résultat retourné
    
    ### Authentification:
    - Tous les endpoints (sauf /health, /api/health) nécessitent JWT
    - Format: `Authorization: Bearer <token>`
    - Générer token: GET /api/auth/token?user_id=xxx
    """,
    docs_url="/docs",
    redoc_url="/redoc",
    openapi_url="/openapi.json",
)

# Instances globales
executor = get_action_executor()
cache = get_transaction_cache()

# Add CORS middleware to allow requests from the mobile frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Allow all origins (localhost:5173, 5174, etc.)
    allow_credentials=False, # Changed to False to be compatible with wildcard origin
    allow_methods=["*"],
    allow_headers=["*", "Authorization"],  # Inclure Authorization header
)

# Add Rate Limiting middleware
app.middleware("http")(rate_limit_middleware)
logger.info("🛡️ Rate limiting middleware enabled")

service = CommandParserService()


def convert_audio_format(audio_bytes: bytes, from_format: str, to_format: str = "wav") -> bytes:
    """
    Convertir l'audio d'un format à un autre
    Nécessaire car Gemini STT ne supporte pas WebM
    """
    if from_format == to_format:
        return audio_bytes
    
    logger.info(f"🔄 Conversion audio: {from_format} → {to_format}")
    
    try:
        # Essayer avec pydub si disponible
        from pydub import AudioSegment
        import struct
        
        if from_format == "webm" and to_format == "wav":
            # WebM → WAV
            try:
                audio = AudioSegment.from_file(io.BytesIO(audio_bytes), format="webm")
                wav_io = io.BytesIO()
                audio.export(wav_io, format="wav")
                wav_data = wav_io.getvalue()
                logger.info(f"✅ WebM→WAV conversion réussie ({len(wav_data)} bytes)")
                return wav_data
            except Exception as e:
                logger.warning(f"⚠️ Erreur conversion WebM: {e}, fallback sur ffmpeg")
        
        # Fallback avec ffmpeg en ligne de commande
        import subprocess
        import tempfile
        import os
        
        with tempfile.NamedTemporaryFile(suffix=f'.{from_format}', delete=False) as f_in:
            f_in.write(audio_bytes)
            f_in.flush()
            
            with tempfile.NamedTemporaryFile(suffix=f'.{to_format}', delete=False) as f_out:
                try:
                    cmd = [
                        'ffmpeg', '-i', f_in.name,
                        '-acodec', 'pcm_s16le',
                        '-ar', '16000',
                        '-ac', '1',
                        f_out.name,
                        '-loglevel', 'error'
                    ]
                    subprocess.run(cmd, check=True, capture_output=True, timeout=10)
                    
                    wav_data = open(f_out.name, 'rb').read()
                    logger.info(f"✅ FFmpeg conversion réussie: {len(wav_data)} bytes")
                    return wav_data
                finally:
                    os.unlink(f_in.name)
                    os.unlink(f_out.name)
    
    except Exception as e:
        logger.warning(f"⚠️ Erreur conversion audio: {e}, utilisation format original")
        return audio_bytes


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/users/profile", tags=["👤 Users"], dependencies=[Depends(require_test_endpoints)])
async def get_profile(user_id: str = "default") -> dict:
    """Mock User Profile Endpoint pour que le Frontend Mobile affiche l'utilisateur"""
    user_data = executor.users_db.get(user_id, executor.users_db["default"])
    return {
        "id": user_id,
        "fullName": user_data.get("name", "Utilisateur Mobile"),
        "phone": user_data.get("phone", "+221771234567"),
        "balance": user_data.get("balance", 0)
    }

@app.get("/api/users/balance", tags=["💰 Users Solde"], dependencies=[Depends(require_test_endpoints)])
async def get_balance(user_id: str = "default") -> dict:
    """Mock User Balance Endpoint pour le Frontend Mobile"""
    user_data = executor.users_db.get(user_id, executor.users_db["default"])
    return {
        "balance": user_data.get("balance", 0),
        "currency": "FCFA"
    }

@app.get("/api/transactions", tags=["📄 Transactions"], dependencies=[Depends(require_test_endpoints)])
async def get_transactions(user_id: str = "default") -> dict:
    """Mock Transactions Endpoint pour le Frontend Mobile"""
    return {
        "transactions": [
            {
                "id": "tx-1",
                "dayLabel": "Aujourd'hui",
                "type": "out",
                "title": "Paiement Facture",
                "desc": "CIE",
                "time": "14:30",
                "amount": "15000"
            }
        ]
    }


@app.post("/api/auth/token", tags=["🔐 Authentication"], dependencies=[Depends(require_test_endpoints)])
async def get_token(user_id: str = "default") -> dict:
    """
    🔐 **Générer un token JWT**
    
    Endpoint de développement pour générer des tokens JWT de test.
    
    **En production**: À remplacer par un système d'authentification réel (OAuth, etc.)
    
    **Exemple**:
    ```
    GET /api/auth/token?user_id=user123
    
    Response:
    {
      "access_token": "eyJ0eXAiOiJKV1QiLCJhbGc...",
      "token_type": "bearer",
      "user_id": "user123",
      "expires_in": "24h"
    }
    ```
    
    **Usage**: Copier le token et l'utiliser dans Authorization header:
    ```
    Authorization: Bearer eyJ0eXAiOiJKV1QiLCJhbGc...
    ```
    """
    token = JWTManager.encode_token(user_id)
    
    logger.info(f"🔐 Token généré pour user_id={user_id}")
    
    return {
        "access_token": token,
        "token_type": "bearer",
        "user_id": user_id,
        "expires_in": "24h"
    }


@app.post("/api/auth/login", tags=["🔐 Authentication"], dependencies=[Depends(require_test_endpoints)])
async def login(phone: str = Body(...), pin: str = Body(...)):
    """
    🔐 **Login utilisateur (MODE TEST)**
    
    Endpoint de développement pour tester le login.
    Accepte n'importe quel numéro de téléphone et PIN.
    
    **Request**:
    ```json
    {
      "phone": "0197722311",
      "pin": "1234"
    }
    ```
    
    **Response**:
    ```json
    {
      "token": "eyJ0eXAiOiJKV1QiLCJhbGc...",
      "user": {
        "id": "user_0197722311",
        "phone": "0197722311",
        "name": "Utilisateur Test",
        "balance": 50000,
        "currency": "XOF"
      }
    }
    ```
    
    ⚠️ EN PRODUCTION: À remplacer par une vraie authentification avec API Mobile Money
    """
    # Mode TEST: Accept any phone/pin combination
    user_id = f"user_{phone}"
    token = JWTManager.encode_token(user_id, {"phone": phone})
    
    logger.info(f"✅ Login TEST pour phone={phone}")
    
    return {
        "token": token,
        "user": {
            "id": user_id,
            "phone": phone,
            "name": f"Utilisateur {phone[-4:]}",
            "balance": 50000,
            "currency": "XOF"
        }
    }


@app.post("/api/auth/register", tags=["🔐 Authentication"], dependencies=[Depends(require_test_endpoints)])
async def register(phone: str = Body(...), pin: str = Body(...)):
    """
    🔐 **Register nouvel utilisateur (MODE TEST)**
    
    Endpoint de développement pour tester la création de compte.
    Accepte n'importe quel numéro de téléphone et PIN.
    
    **Request**:
    ```json
    {
      "phone": "0197722311",
      "pin": "1234"
    }
    ```
    
    **Response**:
    ```json
    {
      "message": "Compte créé avec succès",
      "token": "eyJ0eXAiOiJKV1QiLCJhbGc...",
      "user": {
        "id": "user_0197722311",
        "phone": "0197722311",
        "name": "Utilisateur Test",
        "balance": 50000,
        "currency": "XOF"
      }
    }
    ```
    
    ⚠️ EN PRODUCTION: À remplacer par une vraie création de compte avec API Mobile Money
    """
    # Mode TEST: Always create new account
    user_id = f"user_{phone}"
    token = JWTManager.encode_token(user_id, {"phone": phone})
    
    logger.info(f"✅ Registration TEST pour phone={phone}")
    
    return {
        "message": "Compte créé avec succès",
        "token": token,
        "user": {
            "id": user_id,
            "phone": phone,
            "name": f"Utilisateur {phone[-4:]}",
            "balance": 50000,
            "currency": "XOF"
        }
    }


@app.post("/api/users/contacts", tags=["👤 Users"])
async def sync_contacts(request: Request, payload: ContactsSyncRequest):
    """
    📱 Synchroniser les contacts JSON du mobile vers la base de l'utilisateur.
    Utilisé par le moteur NLP pour router un nom d'usage (ex "maman") en réel numéro de transfert.
    """
    user_id = await extract_user_from_request(request)
        
    user_data = executor.users_db.get(user_id, executor.users_db["default"])
    
    # Store contacts in the user profile (in a real DB, save to explicit Table)
    saved_contacts = {}
    for c in payload.contacts:
        names = c.get("name", [])
        tels = c.get("tel", [])
        if names and tels and tels[0]:
            clean_name = names[0].lower().strip()
            clean_tel = tels[0].replace(" ", "")
            saved_contacts[clean_name] = clean_tel
            
    user_data["contacts"] = saved_contacts
    executor.users_db[user_id] = user_data
    
    logger.info(f"✅ Synchronisé {len(saved_contacts)} contacts pour user_id={user_id}")
    return {"success": True, "synced": len(saved_contacts)}

@app.post("/ai/parse", response_model=ParseCommandResponse)
async def parse_command(request: Request, payload: ParseCommandRequest) -> ParseCommandResponse:
    await extract_user_from_request(request)
    return await service.parse(payload.text)


# ============================================================================
# ENDPOINT AUDIO - TRAITEMENT VOICE COMPLET
# ============================================================================

FON_NOT_UNDERSTOOD = "Je n'ai pas compris. Répétez votre demande."


async def _fon_voice_command(user_id: str, audio_bytes: bytes) -> dict:
    """Commande en fon : solde uniquement. Tout le reste est « unknown » (l'app fait répéter)."""
    try:
        text, confidence = await run_in_threadpool(transcribe_fon, audio_bytes)
    except FonAudioError as e:
        logger.warning(f"🎙️ [fon] {e}")
        text, confidence = "", 0.0
    except FonUnavailable as e:
        logger.error(f"❌ [fon] indisponible : {e}")
        raise HTTPException(status_code=503, detail="La reconnaissance du fon n'est pas disponible.") from e

    intent = detect_fon_intent(text)
    # Pas de transcription dans les logs : elle peut contenir un numéro de téléphone.
    logger.info(f"✅ [fon] intent={intent.value}, user_id={user_id}, confidence={confidence}")
    parsed = ParseCommandResponse(
        intent=intent,
        understood_text=text,
        metadata=ParseMetadata(provider="finanfa", model="finanfa-fon-asr-v6", confidence=confidence),
    )
    response = parsed.model_dump(mode="json")
    if intent == Intent.BALANCE:
        response.update(executor.execute(user_id=user_id, intent=intent).to_dict())
    else:
        response.update(success=False, message=FON_NOT_UNDERSTOOD, requires_confirmation=False,
                        transaction_id=None, data={})
    response["language"] = "fon"
    return response


@app.post("/api/voice-command", tags=["🎙️ Voice Processing"])
async def voice_command(
    request: Request,
    audio_file: UploadFile = File(...),
    language: Literal["fr", "fon"] = Form("fr"),
) -> Response:
    """
    🎙️ **Traiter une commande vocale complète**
    
    Endpoint principal pour traiter les commandes vocales en français.
    Gère: STT (Gemini) → NLP → Exécution d'action
    
    **Authentification**: Requiert JWT (Authorization: Bearer <token>)
    
    **Input**: Fichier audio (WAV, MP3, WebM, etc.)
    
    **Langue**: champ de formulaire optionnel `language` = `fr` (défaut) ou `fon` (solde uniquement ;
    503 si le modèle fon n'est pas installé). Voir docs/nlp/VOICE_SERVICE_INTEGRATION.md
    
    **Fonctionnalités**:
    - ✅ Reconnaissance vocale (STT) avec Gemini 2.0 Flash
    - ✅ Extraction de l'intent et des entités (recipient, amount, etc.)
    - ✅ Synthèse vocale (TTS) de la réponse
    - ✅ Exécution directe pour actions simples
    - ✅ Mise en cache avec demande de confirmation pour actions critiques
    
    **Response JSON**:
    ```json
    {
      "intent": "transfer",
      "message": "Voulez-vous envoyer 5000 francs CFA à Jean?",
      "requires_confirmation": true,
      "transaction_id": "f47ac10b-...",
      "understood_text": "Envoie 5000 à Jean",
      "audio_base64": "UklGRi4A...",
      "data": {
        "amount": 5000,
        "recipient": "Jean"
      }
    }
    ```
    
    **Intents supportés**:
    - `balance`: Consulter le solde
    - `transfer`: Envoyer de l'argent
    - `recharge`: Recharger crédit téléphonique
    - `bill_payment`: Payer une facture
    - `help`: Afficher l'aide
    
    **Notes**:
    - Les actions de transfert/paiement nécessitent une confirmation (POST /api/confirm)
    - Requêtes max: 60/minute par IP, 30/minute par user
    """
    
    try:
        # 0. Authentifier l'utilisateur (extraire user_id du JWT)
        # L'auth est obligatoire : un token expiré/invalide renvoie une 401
        # pour que le client mobile redirige vers le login (pas de fallback silencieux)
        user_id = await extract_user_from_request(request)
        
        # 1. Lire l'audio
        audio_bytes = await audio_file.read()
        audio_format = audio_file.filename.split('.')[-1].lower() if audio_file.filename else "wav"
        
        logger.info(f"🎙️ Commande vocale reçue pour user_id={user_id}: {audio_file.filename} ({len(audio_bytes)} bytes, format={audio_format})")
        
        if language == "fon":
            return Response(
                content=json.dumps(await _fon_voice_command(user_id, audio_bytes), ensure_ascii=False),
                media_type="application/json"
            )

        # Convertir WebM en WAV si nécessaire (Gemini STT ne supporte pas WebM)
        if audio_format.lower() in ("webm", "opus"):
            audio_bytes_converted = convert_audio_format(audio_bytes, audio_format, "wav")
            audio_format = "wav"
            if len(audio_bytes_converted) > 0:
                audio_bytes = audio_bytes_converted
        
        # 2. Traiter avec Gemini Voice Service (TOUT EN UN !)
        logger.info(f"🎙️ Traitement Gemini pour {len(audio_bytes)} bytes ({audio_format})")
        voice_service = get_voice_service()
        result = voice_service.process_voice_command(
            audio_bytes=audio_bytes,
            audio_format=audio_format
        )

        # Si Gemini échoue, renvoyer une erreur claire au frontend
        if not result.get("success", False) or result.get("error"):
            error_msg = result.get("error") or "Voice processing failed"
            if "API Error 403" in error_msg:
                error_msg = "Accès à Gemini bloqué par le réseau (Web Filter 403)."

            logger.error(f"❌ ERREUR TRAITEMENT VOCAL: {error_msg}")
            return Response(
                content=json.dumps({
                    "intent": "unknown",
                    "message": error_msg,
                    "understood_text": "",
                    "requires_confirmation": False,
                    "data": {},
                    "metadata": {
                        "provider": "gemini-rest",
                        "model": settings.gemini_model,
                        "confidence": 0.0,
                        "raw_output": error_msg,
                    },
                }, ensure_ascii=False),
                status_code=200,
                media_type="application/json"
            )
        
        nlp_result: ParseCommandResponse = normalize_parsed_entities(result["nlp_result"])

        logger.info(f"✅ Analyse complétée: intent={nlp_result.intent.value}, user_id={user_id}, confidence={nlp_result.metadata.confidence}")

        # 3. Exécuter l'action selon l'intent
        from app.models import Intent as _Intent

        # Confirmation/annulation vocale ("oui"/"non") → router vers les bons handlers
        if nlp_result.intent == _Intent.CONFIRM:
            tx_id = cache.get_by_user(user_id)
            if tx_id:
                action_result = executor.confirm_action(tx_id.id, user_id)
            else:
                from app.action_executor import ActionResult
                action_result = ActionResult(
                    success=False,
                    intent="confirm",
                    message="Aucune transaction en attente de confirmation."
                )
        elif nlp_result.intent == _Intent.CANCEL:
            tx = cache.get_by_user(user_id)
            if tx:
                action_result = executor.cancel_action(tx.id, user_id)
            else:
                from app.action_executor import ActionResult
                action_result = ActionResult(
                    success=True,
                    intent="cancel",
                    message="Aucune action en cours."
                )
        else:
            action_result = executor.execute(
                user_id=user_id,
                intent=nlp_result.intent,
                amount=nlp_result.amount,
                recipient=nlp_result.recipient,
                service_type=nlp_result.bill_type,
                needs_confirmation=nlp_result.needs_confirmation
            )
        
        logger.info(f"🎯 Exécution action: success={action_result.success}, message={action_result.message}")
        
        # 4. Construire la réponse
        response_data = nlp_result.model_dump()
        response_data.update(action_result.to_dict())
        
        if result["audio_response"]:
            # Si on a l'audio, l'ajouter au JSON
            import base64
            response_data["audio_base64"] = base64.b64encode(result["audio_response"]).decode()
            logger.info(f"🔊 Audio de réponse inclus ({len(result['audio_response'])} bytes)")
        
        return Response(
            content=json.dumps(response_data, ensure_ascii=False),
            media_type="application/json"
        )
        
    except HTTPException:
        # Re-lancer les HTTPException (401 auth, 429 rate-limit, etc.)
        # pour que FastAPI renvoie le bon status code, pas un 500
        raise
    except Exception as e:
        import traceback
        logger.error(f"❌ EXCEPTION CRITIQUE dans /api/voice-command:")
        logger.error(f"   Type: {type(e).__name__}")
        logger.error(f"   Message: {str(e)}")
        logger.error(f"   Traceback:\n{traceback.format_exc()}")
        return Response(
            content=json.dumps({
                "error": "Erreur interne du service vocal.",
                "intent": "unknown"
            }),
            status_code=500,
            media_type="application/json"
        )


@app.get("/api/health", tags=["📊 Monitoring"])
async def api_health():
    """
    📊 **État de santé de l'API**
    
    Endpoint de monitoring pour vérifier que le service vocal est opérationnel.
    
    **Response**:
    ```json
    {
      "status": "ok",
      "service": "Gemini Voice Command Processor",
      "audio_endpoint": "/api/voice-command",
      "cache_transactions": 2,
      "features": [
        "voice_command",
        "balance_check",
        "money_transfer",
        "phone_recharge",
        "bill_payment",
        "action_confirmation"
      ]
    }
    ```
    
    **Utilisation**: À appeler régulièrement par un health checker (Kubernetes, etc.)
    """
    cache.cleanup_expired()
    
    return {
        "status": "ok",
        "service": "Gemini Voice Command Processor",
        "audio_endpoint": "/api/voice-command",
        "cache_transactions": cache.size(),
        "features": [
            "voice_command",
            "balance_check",
            "money_transfer",
            "phone_recharge",
            "bill_payment",
            "action_confirmation"
        ]
    }


# ============================================================================
# ENDPOINTS DE CONFIRMATION/ANNULATION D'ACTIONS
# ============================================================================

from pydantic import BaseModel

class ConfirmRequest(BaseModel):
    transaction_id: str

@app.post("/api/confirm", tags=["✅ Confirmation"])
async def confirm_action(
    request: Request,
    payload: ConfirmRequest,
):
    """
    ✅ **Confirmer une action en attente**
    
    Endpoint appelé quand l'utilisateur confirme une action vocale.
    
    **Authentification**: Requiert JWT
    
    **Workflow**:
    1. POST /api/voice-command → Réponse avec requires_confirmation=true + transaction_id
    2. Frontend affiche la réponse à l'utilisateur (ex: "Confirmer transfert de 5000?")
    3. Utilisateur répond vocalement "Oui"
    4. Frontend appelle POST /api/confirm avec transaction_id
    5. L'app lance l'USSD sur la SIM : ce service n'exécute rien (`data.executed` = false)
    
    **Request**:
    ```json
    {
      "transaction_id": "f47ac10b-58cc-4372-a567-..."
    }
    ```
    
    **Response**:
    ```json
    {
      "success": true,
      "message": "Transfert de 5000 francs CFA vers Jean : l'opération se poursuit sur votre téléphone.",
      "intent": "transfer",
      "data": {
        "amount": 5000,
        "recipient": "Jean",
        "executed": false
      }
    }
    ```
    
    **Erreurs**:
    - `400`: Transaction introuvable ou expirée (TTL 5min)
    - `401`: Token JWT invalide
    """
    # Extraire user_id du JWT (401 si token manquant/expiré → le client redirige vers le login)
    user_id = await extract_user_from_request(request)
    
    logger.info(f"✅ Confirmation reçue pour: {payload.transaction_id} (user_id={user_id})")
    
    result = executor.confirm_action(payload.transaction_id, user_id)
    
    if not result.success:
        raise HTTPException(status_code=400, detail=result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "intent": result.intent,
        "data": result.data
    }


@app.post("/api/cancel")
async def cancel_action(
    request: Request,
    payload: ConfirmRequest,
):
    """
    ❌ Annuler une action en attente
    
    Utilisé après la réponse de refus vocal ("Non")
    """
    # Extraire user_id du JWT (strict — pas de fallback "default")
    user_id = await extract_user_from_request(request)
    
    logger.info(f"❌ Annulation reçue pour: {payload.transaction_id} (user_id={user_id})")
    
    result = executor.cancel_action(payload.transaction_id, user_id)
    
    if not result.success:
        raise HTTPException(status_code=400, detail=result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "intent": result.intent
    }


@app.get("/api/pending-transactions")
async def get_pending_transactions(request: Request):
    """
    📋 Lister les transactions en attente (JWT requis)
    """
    user_id = await extract_user_from_request(request)
    tx = cache.get_by_user(user_id)
    
    if not tx:
        return {"user_id": user_id, "pending": None}
    
    return {
        "user_id": user_id,
        "pending": tx.to_dict()
    }

class BalanceUpdateRequest(BaseModel):
    balance: int
    user_id: str = "default"

@app.post("/api/users/balance", tags=["💰 Users Solde"], dependencies=[Depends(require_test_endpoints)])
async def update_balance(req: BalanceUpdateRequest) -> dict:
    """Met à jour le solde (intercepté via SMS depuis le mobile)"""
    executor.users_db[req.user_id]["balance"] = req.balance
    return {"message": "Solde mis à jour avec succès", "balance": req.balance}
