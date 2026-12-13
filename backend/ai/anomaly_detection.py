"""
AI Model #2: GPS / Route Anomaly Detection.

Phase 1 Fixes:
  - Normalizes timestamps to UTC before subtraction
  - Caps dead-reckoning at 10 minutes (switches to SIGNAL_LOST on long outages)
  - Clamps latitude and wraps projected longitude to [-180, 180]
"""

from __future__ import annotations

from math import atan2, cos, degrees, radians, sin, sqrt
from typing import List, Optional, Tuple

from ..models import RawTelemetryPacket, AIGpsIntelligence
from ._utils import to_utc


class GPSAnomalyDetector:
    """GPS intelligence and kinematic anomaly detection."""

    MAX_REASONABLE_SPEED_KMH = 140.0
    MAX_GPS_JUMP_SPEED_KMH = 160.0
    MAX_DEAD_RECKONING_SECONDS = 600.0  # 10 min cap

    MIN_VALID_LATITUDE = -90.0
    MAX_VALID_LATITUDE = 90.0
    MIN_VALID_LONGITUDE = -180.0
    MAX_VALID_LONGITUDE = 180.0

    GPS_CONFIDENCE_GOOD = 0.90
    GPS_CONFIDENCE_WARNING = 0.55
    GPS_CONFIDENCE_BAD = 0.20

    EARTH_RADIUS_KM = 6371.0088

    @classmethod
    def detect(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIGpsIntelligence:
        result = cls._detect_core(current, history)
        if current.gps is not None:
            result.speed_kmh = current.gps.speed_kmh
            result.heading_deg = current.gps.heading_deg
            result.satellites_count = current.gps.satellites_count
            result.fix_status = current.gps.fix_status
        return result

    @classmethod
    def _detect_core(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIGpsIntelligence:

        if not cls._valid_coordinates(current):
            return cls._handle_gps_loss(current=current, history=history)

        previous = cls._find_previous_valid_packet(current, history)
        if previous is None:
            return cls._first_gps_point(current)

        curr_ts = to_utc(current.timestamp)
        prev_ts = to_utc(previous.timestamp)
        if curr_ts is None or prev_ts is None:
            return cls._timestamp_anomaly(current)

        time_difference = (curr_ts - prev_ts).total_seconds()
        if time_difference <= 0:
            return cls._timestamp_anomaly(current)

        distance_km = cls._calculate_distance(
            previous.gps.lat,
            previous.gps.lng,
            current.gps.lat,
            current.gps.lng,
        )
        calculated_speed = distance_km / (time_difference / 3600.0)
        reported_speed = float(current.gps.speed_kmh or 0.0)

        if calculated_speed > cls.MAX_GPS_JUMP_SPEED_KMH:
            return cls._gps_jump_response(
                current=current,
                previous=previous,
                distance_km=distance_km,
                calculated_speed=calculated_speed,
                time_difference=time_difference,
            )

        if reported_speed > cls.MAX_REASONABLE_SPEED_KMH:
            return cls._speed_anomaly_response(
                current=current,
                reported_speed=reported_speed,
                calculated_speed=calculated_speed,
            )

        speed_difference = abs(reported_speed - calculated_speed)
        speed_mismatch = (
            reported_speed > 5.0
            and calculated_speed > 5.0
            and speed_difference > max(25.0, reported_speed * 0.50)
        )
        if speed_mismatch:
            return cls._speed_mismatch_response(
                current=current,
                reported_speed=reported_speed,
                calculated_speed=calculated_speed,
            )

        return cls._normal_gps_response(
            current=current,
            calculated_speed=calculated_speed,
            distance_km=distance_km,
            time_difference=time_difference,
        )

    @classmethod
    def _valid_coordinates(cls, packet: RawTelemetryPacket) -> bool:
        if packet is None or packet.gps is None:
            return False
        lat, lng = packet.gps.lat, packet.gps.lng
        if lat is None or lng is None:
            return False
        if not (cls.MIN_VALID_LATITUDE <= lat <= cls.MAX_VALID_LATITUDE):
            return False
        if not (cls.MIN_VALID_LONGITUDE <= lng <= cls.MAX_VALID_LONGITUDE):
            return False
        if lat == 0.0 and lng == 0.0:
            return False
        return True

    @classmethod
    def _find_previous_valid_packet(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> Optional[RawTelemetryPacket]:
        curr_ts = to_utc(getattr(current, "timestamp", None))
        candidates = []
        for pkt in history:
            if not cls._valid_coordinates(pkt):
                continue
            pts = to_utc(getattr(pkt, "timestamp", None))
            if pts is None:
                continue
            if curr_ts is not None and pts >= curr_ts:
                continue
            candidates.append((pts, pkt))
        if not candidates:
            return None
        candidates.sort(key=lambda item: item[0])
        return candidates[-1][1]

    @classmethod
    def _handle_gps_loss(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIGpsIntelligence:
        previous = cls._find_previous_valid_packet(current, history)
        if previous is None:
            return AIGpsIntelligence(
                is_valid_kinematic=False,
                kinematic_anomaly_detected=False,
                reason="GPS position unavailable and no previous valid position exists.",
                tracking_mode="SIGNAL_LOST",
                dead_reckoning_lat=None,
                dead_reckoning_lng=None,
                confidence=0.0,
            )

        curr_ts = to_utc(current.timestamp)
        prev_ts = to_utc(previous.timestamp)
        elapsed_seconds = (
            max(0.0, (curr_ts - prev_ts).total_seconds())
            if curr_ts is not None and prev_ts is not None
            else cls.MAX_DEAD_RECKONING_SECONDS + 1.0
        )

        if elapsed_seconds > cls.MAX_DEAD_RECKONING_SECONDS:
            return AIGpsIntelligence(
                is_valid_kinematic=False,
                kinematic_anomaly_detected=False,
                reason=(
                    f"GPS signal lost for {elapsed_seconds / 60.0:.1f} min "
                    f"(exceeds {cls.MAX_DEAD_RECKONING_SECONDS / 60.0:.0f}-min dead-reckoning limit)."
                ),
                tracking_mode="SIGNAL_LOST",
                dead_reckoning_lat=round(previous.gps.lat, 6),
                dead_reckoning_lng=round(previous.gps.lng, 6),
                confidence=0.10,
            )

        speed_kmh = float(previous.gps.speed_kmh or 0.0)
        heading = float(previous.gps.heading_deg or 0.0)

        projected_lat, projected_lng = cls._project_position(
            latitude=previous.gps.lat,
            longitude=previous.gps.lng,
            speed_kmh=speed_kmh,
            heading_deg=heading,
            elapsed_seconds=elapsed_seconds,
        )

        confidence = max(cls.GPS_CONFIDENCE_BAD, 0.85 - (elapsed_seconds / 600.0))

        return AIGpsIntelligence(
            is_valid_kinematic=True,
            kinematic_anomaly_detected=False,
            reason=(
                "GPS fix unavailable. Last valid position projected using "
                "last known speed and heading."
            ),
            tracking_mode="DEAD_RECKONING_ACTIVE",
            dead_reckoning_lat=round(projected_lat, 6),
            dead_reckoning_lng=round(projected_lng, 6),
            confidence=round(confidence, 2),
        )

    @classmethod
    def _first_gps_point(cls, current: RawTelemetryPacket) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=True,
            kinematic_anomaly_detected=False,
            reason="First valid GPS position received. Waiting for another position to calculate movement.",
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=current.gps.lat,
            dead_reckoning_lng=current.gps.lng,
            confidence=0.65,
        )

    @classmethod
    def _timestamp_anomaly(cls, current: RawTelemetryPacket) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=False,
            kinematic_anomaly_detected=True,
            reason="Current GPS telemetry timestamp is not newer than the previous telemetry timestamp.",
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=current.gps.lat,
            dead_reckoning_lng=current.gps.lng,
            confidence=0.20,
        )

    @classmethod
    def _gps_jump_response(
        cls,
        current: RawTelemetryPacket,
        previous: RawTelemetryPacket,
        distance_km: float,
        calculated_speed: float,
        time_difference: float,
    ) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=False,
            kinematic_anomaly_detected=True,
            reason=(
                f"GPS position jump detected. Device moved approximately "
                f"{distance_km:.2f} km in {time_difference:.1f} seconds, "
                f"requiring approximately {calculated_speed:.1f} km/h."
            ),
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=previous.gps.lat,
            dead_reckoning_lng=previous.gps.lng,
            confidence=0.15,
        )

    @classmethod
    def _speed_anomaly_response(
        cls,
        current: RawTelemetryPacket,
        reported_speed: float,
        calculated_speed: float,
    ) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=False,
            kinematic_anomaly_detected=True,
            reason=(
                f"Reported vehicle speed {reported_speed:.1f} km/h exceeds "
                f"the configured maximum of {cls.MAX_REASONABLE_SPEED_KMH:.1f} km/h."
            ),
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=current.gps.lat,
            dead_reckoning_lng=current.gps.lng,
            confidence=0.25,
        )

    @classmethod
    def _speed_mismatch_response(
        cls,
        current: RawTelemetryPacket,
        reported_speed: float,
        calculated_speed: float,
    ) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=False,
            kinematic_anomaly_detected=True,
            reason=(
                f"GPS speed mismatch detected. Device reported {reported_speed:.1f} km/h "
                f"but GPS coordinates imply approximately {calculated_speed:.1f} km/h."
            ),
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=current.gps.lat,
            dead_reckoning_lng=current.gps.lng,
            confidence=0.35,
        )

    @classmethod
    def _normal_gps_response(
        cls,
        current: RawTelemetryPacket,
        calculated_speed: float,
        distance_km: float,
        time_difference: float,
    ) -> AIGpsIntelligence:
        return AIGpsIntelligence(
            is_valid_kinematic=True,
            kinematic_anomaly_detected=False,
            reason=(
                f"GPS movement is kinematically plausible. "
                f"Moved {distance_km:.3f} km in {time_difference:.1f} seconds."
            ),
            tracking_mode="GNSS_LOCKED",
            dead_reckoning_lat=current.gps.lat,
            dead_reckoning_lng=current.gps.lng,
            confidence=cls.GPS_CONFIDENCE_GOOD,
        )

    @classmethod
    def _calculate_distance(cls, lat1: float, lon1: float, lat2: float, lon2: float) -> float:
        lat1_rad = radians(lat1)
        lat2_rad = radians(lat2)
        delta_lat = radians(lat2 - lat1)
        delta_lon = radians(lon2 - lon1)
        a = (
            sin(delta_lat / 2) ** 2
            + cos(lat1_rad) * cos(lat2_rad) * sin(delta_lon / 2) ** 2
        )
        c = 2 * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
        return cls.EARTH_RADIUS_KM * c

    @classmethod
    def _project_position(
        cls,
        latitude: float,
        longitude: float,
        speed_kmh: float,
        heading_deg: float,
        elapsed_seconds: float,
    ) -> Tuple[float, float]:
        distance_km = speed_kmh * elapsed_seconds / 3600.0
        angular_distance = distance_km / cls.EARTH_RADIUS_KM

        heading_rad = radians(heading_deg)
        latitude_rad = radians(latitude)
        longitude_rad = radians(longitude)

        new_lat_rad = latitude_rad + angular_distance * cos(heading_rad)
        denom = cos(new_lat_rad)
        if abs(denom) < 1e-10:
            new_lng_rad = longitude_rad
        else:
            new_lng_rad = longitude_rad + (angular_distance * sin(heading_rad) / denom)

        new_lat = max(-90.0, min(90.0, degrees(new_lat_rad)))
        new_lng = ((degrees(new_lng_rad) + 180.0) % 360.0) - 180.0
        return new_lat, new_lng


AnomalyDetector = GPSAnomalyDetector
GPSAnomalyDetector.filter_gps_kinematics = GPSAnomalyDetector.detect
