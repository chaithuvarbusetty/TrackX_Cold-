"""
Physics-based Cold-Chain Cargo & Hardware Health Metrics:
1. Thermal Excursion Dose (Degree-Minutes)
2. Compressor Pull-Down Efficiency (°C/min)
3. Insulation Leak Index & Magnus Dew-Point / Condensation Risk
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional


def _magnus_dew_point_c(temp_c: float, rh_pct: float) -> float:
    """Computes dew point (°C) using the Magnus-Tetens formula."""
    rh = max(1.0, min(100.0, float(rh_pct)))
    a, b = 17.62, 243.12
    gamma = math.log(rh / 100.0) + (a * temp_c) / (b + temp_c)
    return round((b * gamma) / (a - gamma), 2)


def _run_thermal_kalman_filter(valid: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    2-State Thermal Kalman Filter [T_filtered, dT/dt_c_per_min]:
      - Smooths BLE probe jitter (+-0.3 C)
      - Rejects 1-packet sensor spikes via innovation gating (> 3 sigma)
    """
    x_t = float(valid[0]["cargo_temp_c"])
    x_v = 0.0  # C/min
    p00, p01, p10, p11 = 0.25, 0.0, 0.0, 0.01
    r_meas = 0.09  # ~0.3 C probe measurement std^2
    glitch_filtered = False

    for i in range(1, len(valid)):
        dt = (int(valid[i]["recorded_at_ms"]) - int(valid[i - 1]["recorded_at_ms"])) / 60000.0
        z = float(valid[i]["cargo_temp_c"])
        if dt <= 0 or dt > 60.0:
            x_t, x_v = z, 0.0
            p00, p01, p10, p11 = 0.25, 0.0, 0.0, 0.01
            continue

        # Predict: F = [[1, dt], [0, 1]]
        pred_t = x_t + x_v * dt
        pred_v = x_v
        q_t = 0.008 * dt
        q_v = 0.002 * dt

        fp00 = p00 + dt * p10
        fp01 = p01 + dt * p11
        fp10 = p10
        fp11 = p11
        np00 = fp00 + dt * fp01 + q_t
        np01 = fp01
        np10 = fp10 + dt * fp11
        np11 = fp11 + q_v

        innov = z - pred_t
        s_cov = np00 + r_meas
        # Innovation gate: dampen 1-packet sensor spike (> 3 sigma and > dt-scaled jump)
        is_last = i == (len(valid) - 1)
        jump_gate = max(1.5, 0.35 * dt, 3.0 * math.sqrt(max(s_cov, 1e-6)))
        if abs(innov) > jump_gate:
            r_eff = r_meas * 16.0
            if is_last:
                glitch_filtered = True
        else:
            r_eff = r_meas

        s_eff = np00 + r_eff
        k0 = np00 / s_eff
        k1 = np10 / s_eff

        x_t = pred_t + k0 * innov
        x_v = max(-1.5, min(1.5, pred_v + k1 * innov))
        p00 = (1.0 - k0) * np00
        p01 = (1.0 - k0) * np01
        p10 = np10 - k1 * np00
        p11 = np11 - k1 * np01

    return {
        "kalman_temp_c": round(x_t, 2),
        "kalman_slope_c_per_min": round(x_v, 3),
        "sensor_glitch_filtered": glitch_filtered,
    }


def _resolve_cargo_tau_min(cargo_type: Optional[str]) -> tuple[float, str]:
    """Maps cargo_type to 1st-order thermal lag time constant tau (minutes) and mass profile."""
    c = (cargo_type or "").strip().lower()
    if any(k in c for k in ("frozen", "cryo", "ice")):
        return 75.0, "Frozen Mass"
    if any(k in c for k in ("vaccine", "mrna", "biologic", "pharma", "insulin", "antibiotic")):
        return 50.0, "Gel-Pack Vials"
    if any(k in c for k in ("meat", "fish", "poultry", "dairy", "milk", "beverage")):
        return 35.0, "Chilled Cartons"
    if any(k in c for k in ("leafy", "vegetable", "tomato", "fruit", "produce")):
        return 20.0, "Fresh Produce"
    return 40.0, "Standard Cargo"


def compute_coldchain_physics_metrics(
    history: List[Dict[str, Any]],
    target_min_c: float = 2.0,
    target_max_c: float = 8.0,
    cargo_type: Optional[str] = None,
) -> Dict[str, Any]:
    """Computes deterministic cold-chain physics metrics from ordered telemetry history."""
    valid = [
        p
        for p in history
        if p.get("cargo_temp_c") is not None and p.get("recorded_at_ms") is not None
    ]
    valid.sort(key=lambda r: int(r["recorded_at_ms"]))

    if not valid:
        return {
            "excursion_dose_c_min": 0.0,
            "heat_dose_c_min": 0.0,
            "freeze_dose_c_min": 0.0,
            "excursion_minutes": 0.0,
            "dose_severity": "NONE",
            "pulldown_rate_c_per_min": None,
            "pulldown_status": "NO_DATA",
            "insulation_leak_index": None,
            "insulation_status": "NO_DATA",
            "dew_point_c": None,
            "condensation_risk": "NO_DATA",
            "product_core_temp_c": None,
            "air_vs_core_delta_c": None,
            "thermal_lag_tau_min": None,
            "cargo_thermal_mass": None,
            "product_core_status": "NO_DATA",
            "product_core_series": [],
            "kalman_temp_c": None,
            "kalman_slope_c_per_min": None,
            "sensor_glitch_filtered": False,
        }

    heat_dose = 0.0
    freeze_dose = 0.0
    exc_minutes = 0.0
    cooling_rates: List[float] = []
    leak_ratios: List[float] = []

    for i in range(1, len(valid)):
        prev_p = valid[i - 1]
        cur_p = valid[i]
        dt_min = (int(cur_p["recorded_at_ms"]) - int(prev_p["recorded_at_ms"])) / 60000.0
        if dt_min <= 0 or dt_min > 15.0:
            continue

        t1 = float(prev_p["cargo_temp_c"])
        t2 = float(cur_p["cargo_temp_c"])
        avg_t = 0.5 * (t1 + t2)

        if avg_t > target_max_c:
            heat_dose += (avg_t - target_max_c) * dt_min
            exc_minutes += dt_min
        elif avg_t < target_min_c:
            freeze_dose += (target_min_c - avg_t) * dt_min
            exc_minutes += dt_min

        if dt_min >= 0.05:
            rate = (t2 - t1) / dt_min
            door_open = str(cur_p.get("door_status", "")).upper() == "OPEN"
            comp_on = bool(cur_p.get("compressor_active", True))

            if not door_open and comp_on and rate < 0:
                cooling_rates.append(rate)

            if not door_open and rate > 0:
                amb = cur_p.get("ambient_temp_c")
                if amb is not None and (float(amb) - avg_t) > 2.0:
                    leak_ratios.append(rate / (float(amb) - avg_t))

    total_dose = round(heat_dose + freeze_dose, 2)
    dose_severity = (
        "CRITICAL"
        if total_dose >= 60.0
        else "HIGH"
        if total_dose >= 20.0
        else "MODERATE"
        if total_dose >= 5.0
        else "LOW"
        if total_dose > 0.0
        else "NONE"
    )

    pulldown_rate: Optional[float] = None
    pulldown_status = "NO_COOLING_WINDOW"
    if cooling_rates:
        pulldown_rate = round(sum(cooling_rates) / len(cooling_rates), 3)
        if pulldown_rate <= -0.05:
            pulldown_status = "STRONG"
        elif pulldown_rate <= -0.01:
            pulldown_status = "NORMAL"
        else:
            pulldown_status = "WEAK"

    leak_index: Optional[float] = None
    insulation_status = "INSUFFICIENT_DATA"
    if leak_ratios:
        # Normalized heat-gain coefficient (*1000 for readable scale)
        leak_index = round((sum(leak_ratios) / len(leak_ratios)) * 1000.0, 2)
        if leak_index <= 1.5:
            insulation_status = "GOOD"
        elif leak_index <= 4.0:
            insulation_status = "FAIR"
        else:
            insulation_status = "POOR_SEAL"

    latest = valid[-1]
    latest_temp = float(latest["cargo_temp_c"])
    latest_rh = latest.get("humidity_pct")
    dew_point: Optional[float] = None
    condensation_risk = "SENSOR_UNAVAILABLE"

    if latest_rh is not None:
        rh_val = float(latest_rh)
        dew_point = _magnus_dew_point_c(latest_temp, rh_val)
        if rh_val >= 85.0 or (latest_temp - dew_point) <= 1.5:
            condensation_risk = "HIGH"
        elif rh_val >= 75.0 or (latest_temp - dew_point) <= 3.0:
            condensation_risk = "MODERATE"
        else:
            condensation_risk = "LOW"
    elif latest_temp <= 0.5:
        condensation_risk = "FROST_RISK"

    # 4. Virtual Product Core Temperature (Newton's Law of Cooling / 1st-order thermal lag)
    tau_min, mass_label = _resolve_cargo_tau_min(cargo_type)
    core_temp = float(valid[0]["cargo_temp_c"])
    core_series: List[float] = [round(core_temp, 2)]
    for i in range(1, len(valid)):
        dt_min = (int(valid[i]["recorded_at_ms"]) - int(valid[i - 1]["recorded_at_ms"])) / 60000.0
        air_t = float(valid[i]["cargo_temp_c"])
        if dt_min <= 0 or dt_min > 60.0:
            core_temp = air_t
        else:
            alpha = 1.0 - math.exp(-dt_min / tau_min)
            core_temp = core_temp + (air_t - core_temp) * alpha
        core_series.append(round(core_temp, 2))

    core_rounded = round(core_temp, 2)
    air_vs_core_delta = round(latest_temp - core_rounded, 2)
    air_out_of_band = latest_temp > target_max_c or latest_temp < target_min_c
    core_out_of_band = core_rounded > target_max_c or core_rounded < target_min_c

    if core_out_of_band:
        core_status = "CORE_BREACH"
    elif air_out_of_band:
        core_status = "BUFFER_ACTIVE"
    elif core_rounded >= target_max_c - 0.6 or core_rounded <= target_min_c + 0.6:
        core_status = "WARMING"
    else:
        core_status = "SAFE"

    kalman = _run_thermal_kalman_filter(valid)

    return {
        "excursion_dose_c_min": total_dose,
        "heat_dose_c_min": round(heat_dose, 2),
        "freeze_dose_c_min": round(freeze_dose, 2),
        "excursion_minutes": round(exc_minutes, 1),
        "dose_severity": dose_severity,
        "pulldown_rate_c_per_min": pulldown_rate,
        "pulldown_status": pulldown_status,
        "insulation_leak_index": leak_index,
        "insulation_status": insulation_status,
        "dew_point_c": dew_point,
        "condensation_risk": condensation_risk,
        "product_core_temp_c": core_rounded,
        "air_vs_core_delta_c": air_vs_core_delta,
        "thermal_lag_tau_min": tau_min,
        "cargo_thermal_mass": mass_label,
        "product_core_status": core_status,
        "product_core_series": core_series[-20:],
        "kalman_temp_c": kalman["kalman_temp_c"],
        "kalman_slope_c_per_min": kalman["kalman_slope_c_per_min"],
        "sensor_glitch_filtered": kalman["sensor_glitch_filtered"],
    }


def compute_fefo_shelf_life(
    cargo_type: Optional[str],
    physics_metrics: Optional[Dict[str, Any]],
    air_quality: Optional[Dict[str, Any]] = None,
    target_min_c: float = 2.0,
    target_max_c: float = 8.0,
    history: Optional[List[Dict[str, Any]]] = None,
    shelf_life_days: Optional[float] = None,
    cargo_loaded_at_ms: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Computes Dynamic Remaining Shelf-Life & FEFO Dispatch Priority using:
      - Per-vehicle editable baseline (`shelf_life_days`) or cargo profile default
      - Elapsed transit/storage time (`cargo_loaded_at_ms` or telemetry span)
      - Continuous Q10 / Arrhenius thermal aging across telemetry intervals + CO2/VOC impact
    """
    import time as _time

    pm = physics_metrics or {}
    c = (cargo_type or "").strip().lower()

    is_pharma = any(k in c for k in ("vaccine", "mrna", "biologic", "pharma", "insulin", "antibiotic"))
    is_frozen = any(k in c for k in ("frozen", "cryo", "ice"))
    if is_frozen:
        default_days = 30.0
        base_label = "Frozen Cargo"
    elif any(k in c for k in ("meat", "fish", "poultry")):
        default_days = 4.0
        base_label = "Fresh Protein"
    elif "leafy" in c or "vegetable" in c or "produce" in c:
        default_days = 5.0
        base_label = "Leafy Produce"
    elif "tomato" in c or "fruit" in c:
        default_days = 7.0
        base_label = "Fresh Produce"
    elif is_pharma:
        default_days = 30.0
        base_label = "Pharma Cold Corridor"
    else:
        default_days = 10.0
        base_label = "Chilled Cargo"

    effective_days = float(shelf_life_days) if (shelf_life_days is not None and float(shelf_life_days) > 0) else default_days
    nominal_hours = round(effective_days * 24.0, 1)
    profile_label = f"{base_label} ({effective_days:g}d)"

    dose = float(pm.get("excursion_dose_c_min") or 0.0)
    core_temp = pm.get("product_core_temp_c")
    core_status = str(pm.get("product_core_status") or "SAFE")

    # Multi-gas (CO2 + VOC) spoilage acceleration when equipped
    aq = air_quality or {}
    readings = aq.get("readings") or {}
    has_gas_readings = any(
        readings.get(k) is not None for k in ("co2_ppm", "voc_alcohol", "voc_rel")
    )
    gas_equipped = bool(aq.get("equipped")) or (bool(aq.get("available")) and has_gas_readings)
    gas_loss_pct = 0.0
    gas_mult = 1.0
    if gas_equipped:
        spoilage_risk = float(aq.get("spoilage_risk_pct") or aq.get("risk_score") or 0.0)
        gas_loss_pct = min(50.0, spoilage_risk * 0.55)
        gas_mult = 1.0 + min(1.5, spoilage_risk / 50.0)

    # Continuous Q10 / Arrhenius aging integration across telemetry intervals
    q10 = 3.0 if is_pharma else (2.2 if is_frozen else 2.5)
    valid_hist = sorted(
        [p for p in (history or []) if p.get("cargo_temp_c") is not None and p.get("recorded_at_ms") is not None],
        key=lambda r: int(r["recorded_at_ms"]),
    )
    now_ms = int(_time.time() * 1000)
    if cargo_loaded_at_ms is not None and int(cargo_loaded_at_ms) > 0:
        elapsed_hours = max(0.0, (now_ms - int(cargo_loaded_at_ms)) / 3_600_000.0)
    elif len(valid_hist) >= 2:
        elapsed_hours = max(0.0, (int(valid_hist[-1]["recorded_at_ms"]) - int(valid_hist[0]["recorded_at_ms"])) / 3_600_000.0)
    else:
        elapsed_hours = 0.0

    q10_excess_hours = 0.0
    weighted_factor_sum = 0.0
    dt_total_hrs = 0.0
    if len(valid_hist) >= 2:
        # Use product_core_series if aligned, else fall back to cargo_temp_c
        core_series = pm.get("product_core_series") or []
        core_by_ms: Dict[int, float] = {}
        if core_series and isinstance(core_series[0], dict):
            core_by_ms = {
                int(c_pt["recorded_at_ms"]): float(c_pt["core_temp_c"])
                for c_pt in core_series
                if c_pt.get("recorded_at_ms") is not None and c_pt.get("core_temp_c") is not None
            }
        elif len(core_series) == len(valid_hist):
            core_by_ms = {
                int(valid_hist[idx]["recorded_at_ms"]): float(core_series[idx])
                for idx in range(len(valid_hist))
                if core_series[idx] is not None
            }
        for i in range(1, len(valid_hist)):
            t0 = int(valid_hist[i - 1]["recorded_at_ms"])
            t1 = int(valid_hist[i]["recorded_at_ms"])
            dt_hrs = max(0.0, min(0.25, (t1 - t0) / 3_600_000.0))  # cap offline gap at 15 min
            if dt_hrs <= 0:
                continue
            temp_c = core_by_ms.get(t1, float(valid_hist[i]["cargo_temp_c"]))
            if temp_c > target_max_c:
                over_c = temp_c - target_max_c
                factor = (q10 ** (over_c / 10.0)) * gas_mult
            elif temp_c < target_min_c and not is_frozen:
                under_c = target_min_c - temp_c
                factor = (q10 ** (under_c / 5.0)) * gas_mult
            else:
                factor = 1.0 * gas_mult
            q10_excess_hours += dt_hrs * max(0.0, factor - 1.0)
            weighted_factor_sum += dt_hrs * factor
            dt_total_hrs += dt_hrs

    q10_aging_factor = round(weighted_factor_sum / dt_total_hrs, 2) if dt_total_hrs > 0 else round(gas_mult, 2)

    # Combine continuous Q10 excess aging with instantaneous core/dose/gas degradation
    dose_sensitivity = 0.9 if is_frozen else (1.8 if not is_pharma else 2.2)
    thermal_loss_pct = min(85.0, dose * dose_sensitivity)
    if core_temp is not None:
        ct = float(core_temp)
        if ct > target_max_c:
            thermal_loss_pct = min(92.0, thermal_loss_pct + (ct - target_max_c) * 6.5)
        elif ct < target_min_c and not is_frozen:
            thermal_loss_pct = min(95.0, thermal_loss_pct + (target_min_c - ct) * (15.0 if is_pharma else 9.0))

    dose_loss_hours = nominal_hours * (min(98.0, thermal_loss_pct + gas_loss_pct) / 100.0)
    accelerated_loss_hours = round(max(dose_loss_hours, q10_excess_hours), 1)
    remaining_hours = round(max(0.0, nominal_hours - elapsed_hours - accelerated_loss_hours), 1)
    remaining_pct = round(max(0.0, min(100.0, (remaining_hours / max(1.0, nominal_hours)) * 100.0)), 1)
    remaining_days = round(remaining_hours / 24.0, 1)
    loss_hours = accelerated_loss_hours

    if remaining_pct <= 45.0 or (is_pharma and core_status == "CORE_BREACH" and dose >= 20.0):
        priority = "QUARANTINE"
        label = "Hold / Inspect Cargo" if is_pharma else "Quarantine / Reject Risk"
    elif remaining_pct <= 70.0 or core_status == "CORE_BREACH":
        priority = "EXPEDITE_NOW"
        label = "Check Cargo Before Unload" if is_pharma else "Expedite Immediate Sale"
    elif remaining_pct <= 90.0 or gas_loss_pct >= 8.0 or dose > 0.0:
        priority = "PRIORITIZE_FEFO"
        label = "Deliver First" if is_pharma else "Prioritize Dispatch (FEFO)"
    else:
        priority = "NORMAL"
        label = "Normal Dispatch" if is_pharma else "Normal FEFO Queue"

    gas_note = " + CO₂/VOC gas index" if gas_equipped else " (temp-only)"
    summary = (
        f"{remaining_pct:.0f}% shelf-life remaining ({remaining_days:.1f}d of {effective_days:g}d, "
        f"elapsed {elapsed_hours:.1f}h, Q10 {q10_aging_factor:.2f}×) from excursion dose {dose:.1f}°C·m{gas_note}."
    )

    return {
        "available": True,
        "cargo_category": "PHARMA_GDP" if is_pharma else "PERISHABLE_FOOD",
        "profile_label": profile_label,
        "shelf_life_days": effective_days,
        "nominal_hours": nominal_hours,
        "elapsed_hours": round(elapsed_hours, 1),
        "q10_aging_factor": q10_aging_factor,
        "remaining_hours": remaining_hours,
        "remaining_days": remaining_days,
        "remaining_pct": remaining_pct,
        "accelerated_loss_hours": loss_hours,
        "fefo_priority": priority,
        "fefo_label": label,
        "gas_factor_active": gas_equipped,
        "summary": summary,
    }


def compute_energy_efficiency_metrics(
    history: List[Dict[str, Any]],
    physics_metrics: Optional[Dict[str, Any]] = None,
    fuel_mode: str = "DIESEL_LPH",
    rated_power_kw: float = 3.5,
    energy_tariff_inr: float = 9.5,
    diesel_lph: float = 2.5,
    diesel_price_inr: float = 95.0,
) -> Dict[str, Any]:
    """
    Phase A Software Energy & Compressor Efficiency Engine:
      - Infers active cooling duty cycle % from sealed cooling intervals (or hardware sense)
      - Computes Seal-Drift Energy Penalty vs healthy 0.02 C/min baseline
      - Estimates Door-Open + excess cooling cost in INR (Diesel L/hr for reefers or kWh for electric)
    """
    valid = [
        p
        for p in history
        if p.get("cargo_temp_c") is not None and p.get("recorded_at_ms") is not None
    ]
    valid.sort(key=lambda r: int(r["recorded_at_ms"]))
    if len(valid) < 2:
        return {"available": False, "reason": "INSUFFICIENT_DATA"}

    total_min = 0.0
    cooling_min = 0.0
    door_open_min = 0.0
    ambient_deltas: List[float] = []
    saw_comp_off = False

    for i in range(1, len(valid)):
        p1, p2 = valid[i - 1], valid[i]
        dt = (int(p2["recorded_at_ms"]) - int(p1["recorded_at_ms"])) / 60000.0
        if dt <= 0 or dt > 15.0:
            continue
        total_min += dt

        t1, t2 = float(p1["cargo_temp_c"]), float(p2["cargo_temp_c"])
        rate = (t2 - t1) / dt
        door_open = str(p2.get("door_status", "")).upper() == "OPEN"
        comp_flag = p2.get("compressor_active")
        if comp_flag is False:
            saw_comp_off = True

        if door_open:
            door_open_min += dt
            amb = p2.get("ambient_temp_c")
            if amb is not None:
                ambient_deltas.append(max(1.0, float(amb) - t2))

        # Active cooling: hardware sense explicitly False stops count; otherwise infer from sealed dT/dt < 0 or holding near setpoint
        if not door_open:
            if comp_flag is False:
                pass
            elif rate < -0.005 or (comp_flag is True and saw_comp_off):
                cooling_min += dt
            elif abs(rate) <= 0.015 and p2.get("ambient_temp_c") is not None and (float(p2["ambient_temp_c"]) - t2) > 15.0:
                # Holding cold against hot ambient requires active compressor duty
                cooling_min += dt * 0.55

    if total_min <= 0:
        return {"available": False, "reason": "INSUFFICIENT_DATA"}

    duty_cycle_pct = round(min(100.0, max(0.0, (cooling_min / total_min) * 100.0)), 1)

    # Seal-drift penalty vs 0.02 C/min healthy baseline
    pm = physics_metrics or {}
    leak_idx = pm.get("insulation_leak_index")
    # leak_index ~ 1.5 corresponds to healthy ~0.02-0.03 C/min
    if leak_idx is not None and float(leak_idx) > 1.5:
        excess_ratio = min(0.85, (float(leak_idx) - 1.5) / 4.5)
    else:
        excess_ratio = 0.0
    seal_drift_penalty_pct = round(excess_ratio * 100.0, 1)
    excess_seal_min = round(cooling_min * excess_ratio, 1)

    # Door-open recovery penalty (~1.8x cooling minutes needed per door-open minute scaled by ambient delta)
    avg_amb_delta = (sum(ambient_deltas) / len(ambient_deltas)) if ambient_deltas else 25.0
    door_heat_factor = max(1.0, min(2.5, avg_amb_delta / 18.0))
    door_recovery_min = round(door_open_min * door_heat_factor, 1)

    active_hrs = cooling_min / 60.0
    waste_hrs = (excess_seal_min + door_recovery_min) / 60.0
    if fuel_mode == "DIESEL_LPH":
        total_units = round(active_hrs * diesel_lph, 2)
        total_cost_inr = round(total_units * diesel_price_inr, 2)
        estimated_waste_inr = round(waste_hrs * diesel_lph * diesel_price_inr, 2)
        rate_basis = f"Diesel {diesel_lph:.1f} L/hr · ₹{diesel_price_inr:.0f}/L"
        usage_label = f"{total_units:.2f} L @ ₹{diesel_price_inr:.0f}/L"
    else:
        total_units = round(active_hrs * rated_power_kw, 2)
        total_cost_inr = round(total_units * energy_tariff_inr, 2)
        estimated_waste_inr = round(waste_hrs * rated_power_kw * energy_tariff_inr, 2)
        rate_basis = f"Electric {rated_power_kw:.1f} kW · ₹{energy_tariff_inr:.1f}/kWh"
        usage_label = f"{total_units:.2f} kWh @ ₹{energy_tariff_inr:.1f}/kWh"

    return {
        "available": True,
        "fuel_mode": fuel_mode,
        "rate_basis": rate_basis,
        "usage_label": usage_label,
        "inference_mode": "HARDWARE_SENSE" if saw_comp_off else "SLOPE_INFERRED",
        "monitored_minutes": round(total_min, 1),
        "active_cooling_minutes": round(cooling_min, 1),
        "duty_cycle_pct": duty_cycle_pct,
        "seal_drift_penalty_pct": seal_drift_penalty_pct,
        "excess_cooling_minutes": excess_seal_min,
        "door_open_minutes": round(door_open_min, 1),
        "total_energy_kwh": total_units if fuel_mode != "DIESEL_LPH" else round(active_hrs * rated_power_kw, 2),
        "total_energy_cost_inr": total_cost_inr,
        "estimated_waste_inr": estimated_waste_inr,
        "rated_power_kw": rated_power_kw,
        "energy_tariff_inr": energy_tariff_inr,
    }
