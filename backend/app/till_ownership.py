import ipaddress

from .models import OfflineDevice, Workstation
from .offline_refusals import refusal


def till_access(db, session, device):
    if session is None:
        return None
    owner = session.workstation or ""
    allowed = owner == device.id
    legacy = False
    try:
        address = ipaddress.ip_address(owner)
        legacy = True
        same_ip = ipaddress.ip_address(device.workstation_ip) == address
        devices = db.query(OfflineDevice).filter_by(workstation_ip=device.workstation_ip, active=True).count()
        allowed = same_ip and devices == 1
    except (ValueError, TypeError):
        pass
    result = {"session_id": session.id, "workstation": owner, "device_id": device.id, "allowed": allowed}
    if not allowed:
        code = "till_workstation_unverified" if not owner or legacy else "till_other_workstation"
        label = owner
        original_device = db.get(OfflineDevice, owner) if owner and not legacy else None
        station = db.query(Workstation).filter_by(ip=original_device.workstation_ip).first() if original_device else None
        if station:
            label = station.name or station.hostname or owner
        reason = f"Votre caisse est ouverte sur le poste {label}. Vendez depuis ce poste, ou clôturez-la puis ouvrez-en une sur ce poste." if owner else "Cette ancienne caisse ne précise pas son poste d'origine."
        result.update(refusal(code, reason))
    return result
