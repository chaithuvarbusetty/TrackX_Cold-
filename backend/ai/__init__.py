"""
TracX AI Models package (Phase 2: Closed-Loop MLOps + Supervised Classifiers).
"""

from .ai_engine import AIEngine
from .temperature_prediction import TemperaturePredictor
from .incident_classifier import IncidentClassifier
from .air_quality import AirQualityIntelligence
from .anomaly_detection import GPSAnomalyDetector, AnomalyDetector
from .recommendations import DriverBehaviorModel, OperatorRecommendations, AIRecommendations
from .risk_analysis import TamperRiskModel, RiskAnalysisModel
from .health_score import HealthScoreModel
from .risk_fusion import AIRiskFusion
from .ml_registry import MLModelRegistry
from .feedback_store import PredictionFeedbackStore, VALID_FEEDBACK_LABELS
from .drift_monitor import DriftMonitor

__all__ = [
    "AIEngine",
    "TemperaturePredictor",
    "IncidentClassifier",
    "AirQualityIntelligence",
    "GPSAnomalyDetector",
    "AnomalyDetector",
    "DriverBehaviorModel",
    "OperatorRecommendations",
    "AIRecommendations",
    "TamperRiskModel",
    "RiskAnalysisModel",
    "HealthScoreModel",
    "AIRiskFusion",
    "MLModelRegistry",
    "PredictionFeedbackStore",
    "VALID_FEEDBACK_LABELS",
    "DriftMonitor",
]
