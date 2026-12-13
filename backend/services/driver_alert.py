"""Driver-First Alert Loop: In-cab GPIO buzzer/LED commands + regional WhatsApp/IVR hook."""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.request
from typing import Any, Dict, List, Optional

# One-shot per escalation tier per incident + cooldown fallback
_LAST_NOTIFIED_TIER: Dict[str, str] = {}


def _compute_door_open_duration_sec(history: List[Dict[str, Any]], latest: Dict[str, Any]) -> int:
    """Computes continuous DOOR_OPEN duration in seconds with 2-packet hysteresis against reed-switch flutter."""
    ordered = list(history) + [latest]
    if str(latest.get("door_status", "")).upper() != "OPEN":
        if not ordered[:-1] or str(ordered[-2].get("door_status", "")).upper() != "OPEN":
            return 0
    latest_ms = int(latest.get("recorded_at_ms") or time.time() * 1000)
    first_open_ms = latest_ms
    sealed_streak = 0
    for row in reversed(ordered[:-1]):
        if str(row.get("door_status", "")).upper() != "OPEN":
            sealed_streak += 1
            if sealed_streak >= 2:
                break
            continue
        sealed_streak = 0
        ts_ms = row.get("recorded_at_ms")
        if ts_ms is not None:
            first_open_ms = int(ts_ms)
    return max(0, int((latest_ms - first_open_ms) // 1000))


def _dispatch_webhook_async(url: str, payload: Dict[str, Any]) -> None:
    def _send():
        try:
            data = json.dumps(payload).encode("utf-8")
            req = urllib.request.Request(
                url,
                data=data,
                headers={"Content-Type": "application/json", "User-Agent": "ColdChain-TracX/2.0"},
                method="POST",
            )
            urllib.request.urlopen(req, timeout=3.0)
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


def _compute_critical_duration_sec(
    history: List[Dict[str, Any]], latest: Dict[str, Any], target_min_c: float, target_max_c: float
) -> int:
    """Computes continuous critical condition duration (breach, power off, or door open) in seconds."""
    ordered = list(history) + [latest]

    def _is_crit(row: Dict[str, Any]) -> bool:
        door_open = str(row.get("door_status", "")).upper() == "OPEN"
        comp_off = row.get("compressor_active") is False
        t = row.get("cargo_temp_c")
        breach = t is not None and (float(t) > target_max_c or float(t) < target_min_c)
        return door_open or comp_off or breach

    if not _is_crit(latest):
        # Require 2 consecutive normal packets to auto-cancel (hysteresis against reed-switch flutter)
        if not ordered[:-1] or not _is_crit(ordered[-2]):
            return 0
    latest_ms = int(latest.get("recorded_at_ms") or time.time() * 1000)
    first_crit_ms = latest_ms
    normal_streak = 0
    for row in reversed(ordered[:-1]):
        if not _is_crit(row):
            normal_streak += 1
            if normal_streak >= 2:
                break
            continue
        normal_streak = 0
        ts_ms = row.get("recorded_at_ms")
        if ts_ms is not None:
            first_crit_ms = int(ts_ms)
    return max(0, int((latest_ms - first_crit_ms) // 1000))


def evaluate_driver_alert_loop(
    device_id: str,
    history: List[Dict[str, Any]],
    latest: Optional[Dict[str, Any]],
    target_min_c: float = 2.0,
    target_max_c: float = 8.0,
    dispatch_external: bool = False,
) -> Dict[str, Any]:
    """
    Evaluates immediate driver-facing conditions:
      - DOOR_OPEN > 3 min (180s) -> In-cab buzzer + regional alert
      - Compressor OFF with warming chamber -> In-cab red LED + buzzer
      - Thermal breach -> In-cab red LED + buzzer
    """
    if not latest:
        return {
            "buzzer_active": False,
            "led_state": "GREEN_SOLID",
            "trigger": "NONE",
            "door_open_duration_sec": 0,
            "driver_message": "Normal operation.",
            "localized_messages": {},
            "whatsapp_ivr_configured": bool(os.environ.get("DRIVER_WHATSAPP_WEBHOOK_URL", "").strip()),
        }

    door_open_sec = _compute_door_open_duration_sec(history, latest)
    crit_duration_sec = _compute_critical_duration_sec(history, latest, target_min_c, target_max_c)
    comp_on = bool(latest.get("compressor_active", True))
    temp_c = latest.get("cargo_temp_c")
    temp_val = float(temp_c) if temp_c is not None else None

    trigger = "NONE"
    buzzer_active = False
    led_state = "GREEN_SOLID"
    en_msg = "Cargo chamber sealed and operating normally."
    hi_msg = "कार्गो चैंबर सुरक्षित है और सामान्य रूप से काम कर रहा है।"
    te_msg = "కార్గో చాంబర్ సురక్షితంగా ఉంది మరియు సాధారణంగా పనిచేస్తోంది."
    ta_msg = "சரக்கு பெட்டி பாதுகாப்பாகவும் சாதாரணமாகவும் செயல்படுகிறது."

    if door_open_sec >= 180:
        mins = max(3, door_open_sec // 60)
        trigger = "DOOR_OPEN_3M"
        buzzer_active = True
        led_state = "AMBER_BLINK"
        en_msg = f"CLOSE REAR DOOR NOW: Door open for {mins} min on {device_id}."
        hi_msg = f"चेतावनी: {device_id} का पिछला दरवाज़ा {mins} मिनट से खुला है, कृपया तुरंत बंद करें।"
        te_msg = f"హెచ్చరిక: {device_id} వెనుక తలుపు {mins} నిమిషాలుగా తెరిచి ఉంది, వెంటనే మూసివేయండి."
        ta_msg = f"எச்சரிக்கை: {device_id} பின் கதவு {mins} நிமிடங்களாக திறந்துள்ளது, உடனே மூடவும்."
    elif not comp_on and temp_val is not None and temp_val >= (target_max_c - 0.5):
        trigger = "REEFER_POWER_FAULT"
        buzzer_active = True
        led_state = "RED_BLINK"
        en_msg = f"REEFER OFF ALERT: Check compressor power on {device_id} ({temp_val:.1f}°C)."
        hi_msg = f"चेतावनी: {device_id} का कूलिंग यूनिट बंद है ({temp_val:.1f}°C), पावर जांचें।"
        te_msg = f"హెచ్చరిక: {device_id} కూలింగ్ యూనిట్ ఆఫ్‌లో ఉంది ({temp_val:.1f}°C), పవర్ చెక్ చేయండి."
        ta_msg = f"எச்சரிக்கை: {device_id} குளிரூட்டி அணைந்துள்ளது ({temp_val:.1f}°C), மின்சாரத்தை சரிபார்க்கவும்."
    elif temp_val is not None and (temp_val > target_max_c or temp_val < target_min_c):
        trigger = "THERMAL_BREACH"
        buzzer_active = True
        led_state = "RED_SOLID"
        en_msg = f"TEMP BREACH on {device_id}: {temp_val:.1f}°C (Limit {target_min_c:.1f}–{target_max_c:.1f}°C)."
        hi_msg = f"तापमान अलर्ट: {device_id} का तापमान {temp_val:.1f}°C सीमा से बाहर है।"
        te_msg = f"ఉష్ణోగ్రత హెచ్చరిక: {device_id} ఉష్ణోగ్రత {temp_val:.1f}°C పరిధి దాటింది."
        ta_msg = f"வெப்பநிலை எச்சரிக்கை: {device_id} வெப்பநிலை {temp_val:.1f}°C வரம்பை மீறியுள்ளது."

    escalation_tier = "NONE"
    escalation_label = "Auto-Canceled / Normal"
    if buzzer_active:
        if crit_duration_sec >= 900:
            escalation_tier = "T+15M_OPS_MANAGEMENT"
            escalation_label = "T+15m Escalated -> Ops Management"
        elif crit_duration_sec >= 300:
            escalation_tier = "T+5M_SHIFT_SUPERVISOR"
            escalation_label = "T+5m Escalated -> Shift Supervisor"
        else:
            escalation_tier = "T+0M_DRIVER_LOCAL"
            escalation_label = "T+0m Active -> Driver & In-Cab Buzzer"

    webhook_url = os.environ.get("DRIVER_WHATSAPP_WEBHOOK_URL", "").strip()
    if not buzzer_active and crit_duration_sec == 0:
        _LAST_NOTIFIED_TIER.pop(device_id, None)
    elif dispatch_external and buzzer_active and webhook_url:
        if _LAST_NOTIFIED_TIER.get(device_id) != escalation_tier:
            _LAST_NOTIFIED_TIER[device_id] = escalation_tier
            _dispatch_webhook_async(
                webhook_url,
                {
                    "device_id": device_id,
                    "trigger": trigger,
                    "escalation_tier": escalation_tier,
                    "door_open_duration_sec": door_open_sec,
                    "critical_duration_sec": crit_duration_sec,
                    "cargo_temp_c": temp_val,
                    "messages": {"en": en_msg, "hi": hi_msg, "te": te_msg, "ta": ta_msg},
                },
            )

    return {
        "buzzer_active": buzzer_active,
        "led_state": led_state,
        "trigger": trigger,
        "door_open_duration_sec": door_open_sec,
        "critical_duration_sec": crit_duration_sec,
        "escalation_tier": escalation_tier,
        "escalation_label": escalation_label,
        "driver_message": en_msg,
        "localized_messages": {"en": en_msg, "hi": hi_msg, "te": te_msg, "ta": ta_msg},
        "whatsapp_ivr_configured": bool(webhook_url),
    }
