from fastapi import HTTPException


MESSAGES = {
    "till_other_workstation": "Cette caisse appartient à un autre poste ; la vente hors ligne n'est pas possible ici.",
    "till_workstation_unverified": "Le poste d'origine de cette ancienne caisse n'est pas vérifié ; clôturez-la puis ouvrez-en une sur ce poste pour vendre hors ligne.",
    "provisional_till_unreconciled": "La caisse provisoire attend un rapprochement ; les opérations restent conservées.",
    "offline_authorization_expired": "Votre autorisation hors ligne a expiré ; reconnectez-vous au serveur.",
    "offline_authorization_revoked": "Votre autorisation hors ligne a été retirée ; reconnectez-vous et contactez l'administrateur.",
    "workstation_not_authorized": "Ce poste n'est pas autorisé ; contactez l'administrateur.",
    "sync_conflict": "Une opération nécessite un rapprochement ; l'original reste conservé.",
    "security_refusal": "La vérification de sécurité a refusé l'opération ; contactez l'administrateur.",
}


class OfflineRefusal(HTTPException):
    def __init__(self, status, code, reason):
        self.code = code
        super().__init__(status, reason)


def refusal(code, reason):
    return {"code": code, "message": MESSAGES.get(code, MESSAGES["sync_conflict"]), "reason": reason}


def error_refusal(error):
    status = getattr(error, "status_code", 409)
    code = getattr(error, "code", None) or ("offline_authorization_expired" if status == 401 else "security_refusal" if status == 403 else "sync_conflict")
    return refusal(code, str(getattr(error, "detail", "Données de l'événement invalides : vérification administrateur nécessaire")))
