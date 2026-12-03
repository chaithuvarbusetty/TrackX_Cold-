import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildTelemetryCsv } from './csvExport';
import {
  TRANSPORT_THERMAL_STANDARDS,
  evaluateVehicleThermalFlow,
} from './thermalFlow';
import { getVehicleCargoProfile } from './vehicleCargo';
import {
  computeCorridorCenter,
  formatCompassDirection,
  HYDERABAD_DEFAULT_CENTER,
  isMapsQuotaError,
  normalizeCameraAzimuthDeg,
  normalizeHeadingDeg,
  resolveStreetViewPosition,
} from './mapHelpers';
import {
  computeFlyoverVehiclePose,
  computeWrappedForwardDistance,
  HERO_DEFAULT_LANE_Z,
  resolveInitialTrafficSpacing,
  stepTrafficVehicles,
  type TrafficAgentState,
} from './trafficPhysics';
import type { FleetTableRow, TelemetryPoint } from '../shared/types';

function makeFleetRow(overrides: Partial<FleetTableRow>): FleetTableRow {
  return {
    device_id: 'GW-001',
    node_id: 'NODE-001',
    vehicle_name: 'Pharma Reefer',
    cargo_type: 'mRNA Vaccines (2–8°C)',
    current_temp_c: 4.5,
    ambient_temp_c: 30,
    target_min_c: 2.0,
    target_max_c: 8.0,
    lat: 17.4483,
    lng: 78.3915,
    speed_kmh: 44,
    heading_deg: 90,
    network_rssi_dbm: -74,
    connectivity: 'ONLINE',
    operational_state: 'IN_TRANSIT',
    security: 'SEALED',
    tamper: false,
    status: 'OPTIMAL',
    health_score: 96,
    health_rating: 'GOOD',
    predicted_temp_30m_c: 4.6,
    excursion_risk_pct: 8,
    distance_km: 120,
    address: 'HITEC City, Hyderabad',
    geofence_name: null,
    last_seen_ms: Date.now(),
    last_seen_str: 'Just now',
    packet_age_sec: 1,
    seq: 100,
    compressor_active: true,
    history_temps: [4.4, 4.5, 4.5],
    ...overrides,
  };
}

describe('Telemetry CSV Export & Thermal Flowchart Evaluator', () => {
  it('formats telemetry history to RFC-4180 CSV with escaped address fields', () => {
    const sample: TelemetryPoint = {
      seq: 42,
      device_id: 'GW-001',
      node_id: 'NODE-001',
      recorded_at_ms: 1700000000000,
      timestamp: '2026-11-18T12:00:00.000Z',
      cargo_temp_c: 4.35,
      ambient_temp_c: 30.2,
      humidity_pct: 55.1,
      lat: 17.448312,
      lng: 78.391544,
      altitude_m: 542,
      speed_kmh: 48.2,
      heading_deg: 90,
      satellites: 12,
      location_accuracy_m: 2.8,
      network_rssi_dbm: -74,
      lte_csq: 19,
      node_rssi_dbm: -64,
      node_connected: true,
      door_status: 'SEALED',
      tamper: false,
      battery_pct: 94,
      compressor_active: true,
      distance_km: 124.512,
      address: 'HITEC City, Hub',
      sub_area: 'Madhapur, "West" Zone',
      geofence_name: 'Hyderabad Hub',
      geofence_inside: true,
    };

    const csv = buildTelemetryCsv([sample]);
    const lines = csv.split('\r\n');
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith('seq,device_id,node_id,timestamp,cargo_temp_c'));
    assert.ok(lines[1].includes('"HITEC City, Hub"'));
    assert.ok(lines[1].includes('"Madhapur, ""West"" Zone"'));
    assert.ok(lines[1].includes('4.35'));
  });

  it('classifies per-vehicle thermal flowchart stages accurately across Optimal, Warning, Critical, and Offline', () => {
    const optimal = evaluateVehicleThermalFlow(makeFleetRow({ current_temp_c: 4.5 }));
    assert.equal(optimal.stage, 'OPTIMAL');

    const warningHigh = evaluateVehicleThermalFlow(makeFleetRow({ current_temp_c: 7.3 }));
    assert.equal(warningHigh.stage, 'WARNING');

    const warningRisk = evaluateVehicleThermalFlow(
      makeFleetRow({ current_temp_c: 5.8, excursion_risk_pct: 48 })
    );
    assert.equal(warningRisk.stage, 'WARNING');

    const criticalTemp = evaluateVehicleThermalFlow(makeFleetRow({ current_temp_c: 8.6 }));
    assert.equal(criticalTemp.stage, 'CRITICAL');

    const criticalDoor = evaluateVehicleThermalFlow(
      makeFleetRow({ current_temp_c: 4.5, security: 'OPEN', tamper: true })
    );
    assert.equal(criticalDoor.stage, 'CRITICAL');

    const offline = evaluateVehicleThermalFlow(
      makeFleetRow({ connectivity: 'OFFLINE', packet_age_sec: 420 })
    );
    assert.equal(offline.stage, 'OFFLINE');

    assert.ok(TRANSPORT_THERMAL_STANDARDS.length >= 8);
  });

  it('distinguishes vehicle body silhouettes and transported cargo items clearly', () => {
    const semi = getVehicleCargoProfile('Pharma Reefer TS-09-UA-4102', 'mRNA Vaccines (2–8°C)');
    const van = getVehicleCargoProfile('CryoVan TS-07-EC-1904', 'Monoclonal Antibodies');
    const carrier = getVehicleCargoProfile('MedLine Carrier TS-08-FG-3318', 'Plasma Derivatives');
    const box = getVehicleCargoProfile('BioCold Box TS-08-BD-2291', 'Insulin & Biologics');

    assert.equal(semi.bodyType, 'semi-reefer');
    assert.equal(semi.cargoShortLabel, 'mRNA Vaccines');
    assert.equal(van.bodyType, 'sprinter-van');
    assert.equal(van.cargoShortLabel, 'mAb Antibodies');
    assert.equal(carrier.bodyType, 'cryo-carrier');
    assert.equal(carrier.cargoShortLabel, 'Plasma');
    assert.equal(box.bodyType, 'box-truck');
    assert.equal(box.cargoShortLabel, 'Insulin');
    assert.notEqual(semi.accentHex, van.accentHex);
  });
});

describe('Google Maps & Street View Helpers', () => {
  it('normalizes headings and formats cardinal compass directions cleanly', () => {
    assert.equal(normalizeHeadingDeg(375), 15);
    assert.equal(normalizeHeadingDeg(-45), 315);
    assert.equal(normalizeHeadingDeg(undefined), 0);
    assert.equal(normalizeCameraAzimuthDeg(-Math.PI / 2), 270);
    assert.equal(formatCompassDirection(90), '90° E');
    assert.equal(formatCompassDirection(315), '315° NW');
  });

  it('resolves valid vehicle coordinates for Street View and falls back safely on invalid/null points', () => {
    assert.deepEqual(resolveStreetViewPosition(17.4483, 78.3915), {
      lat: 17.4483,
      lng: 78.3915,
    });
    assert.deepEqual(resolveStreetViewPosition(0, 0), HYDERABAD_DEFAULT_CENTER);
    assert.deepEqual(resolveStreetViewPosition(Number.NaN, 78.39), HYDERABAD_DEFAULT_CENTER);
    assert.deepEqual(resolveStreetViewPosition(120, 78.39), HYDERABAD_DEFAULT_CENTER);
  });

  it('computes fleet corridor centroid from valid points and detects Maps quota errors', () => {
    const center = computeCorridorCenter([
      { lat: 17.4, lng: 78.3 },
      { lat: 17.5, lng: 78.4 },
      { lat: 0, lng: 0 },
    ]);
    assert.deepEqual(center, { lat: 17.45, lng: 78.35 });
    assert.deepEqual(computeCorridorCenter([]), HYDERABAD_DEFAULT_CENTER);

    assert.equal(isMapsQuotaError(new Error('OverQuotaMapError: quota exceeded')), true);
    assert.equal(isMapsQuotaError('RESOURCE_EXHAUSTED'), true);
    assert.equal(isMapsQuotaError(new Error('Network timeout')), false);
  });
});

describe('Traffic Vehicle Collision-Avoidance Physics & Flyover Continuity', () => {
  it('separates overlapping spawn positions along a forward ground lane', () => {
    const agents: TrafficAgentState[] = [
      {
        id: 'lead',
        x: -100,
        laneZ: 144,
        targetLaneZ: 144,
        direction: -1,
        halfLength: 25,
        cruiseKmh: 35,
        currentKmh: 35,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
      {
        id: 'follow',
        x: -90,
        laneZ: 144,
        targetLaneZ: 144,
        direction: -1,
        halfLength: 40,
        cruiseKmh: 75,
        currentKmh: 75,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
    ];

    resolveInitialTrafficSpacing(agents, 74, 2700, 30, HERO_DEFAULT_LANE_Z);
    const gap =
      computeWrappedForwardDistance(agents[1].x, agents[0].x, 2700, -1) -
      agents[0].halfLength -
      agents[1].halfLength;
    assert.ok(gap >= 29.9, `expected gap >= 30, got ${gap}`);
  });

  it('prevents faster rear vehicle from passing through slower leader and never enters Hero exclusive lane 96', () => {
    const agents: TrafficAgentState[] = [
      {
        id: 'slow-bus',
        x: -120,
        laneZ: 144,
        targetLaneZ: 144,
        direction: -1,
        halfLength: 49,
        cruiseKmh: 28,
        currentKmh: 28,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
      {
        id: 'fast-car',
        x: -20,
        laneZ: 144,
        targetLaneZ: 144,
        direction: -1,
        halfLength: 26,
        cruiseKmh: 85,
        currentKmh: 85,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
    ];

    for (let step = 0; step < 200; step++) {
      stepTrafficVehicles(agents, 55, 74, 0.75, 2700, 0.05, false, HERO_DEFAULT_LANE_Z);

      // Must never merge into Hero exclusive lane
      assert.equal(agents[1].laneZ, 144);
      assert.equal(agents[1].targetLaneZ, 144);

      const bumperGap =
        computeWrappedForwardDistance(agents[1].x, agents[0].x, 2700, -1) -
        agents[0].halfLength -
        agents[1].halfLength;
      assert.ok(
        bumperGap >= 23.9,
        `step ${step}: vehicles overlapped! bumperGap=${bumperGap}`
      );
    }
  });

  it('maintains safe bumper separation on oncoming +X lanes across the wrap-around seam without crossing center median', () => {
    const agents: TrafficAgentState[] = [
      {
        id: 'oncoming-lead',
        x: 1335,
        laneZ: -96,
        targetLaneZ: -96,
        direction: 1,
        halfLength: 29,
        cruiseKmh: 30,
        currentKmh: 30,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
      {
        id: 'oncoming-follow',
        x: 1220,
        laneZ: -96,
        targetLaneZ: -96,
        direction: 1,
        halfLength: 26,
        cruiseKmh: 92,
        currentKmh: 92,
        minTrafficTier: 0,
        visible: true,
        braking: false,
        laneChangeTimer: 0,
      },
    ];

    for (let step = 0; step < 140; step++) {
      stepTrafficVehicles(agents, 60, 74, 0.8, 2700, 0.05, false, HERO_DEFAULT_LANE_Z);
      assert.ok(agents[0].laneZ < 0 && agents[1].laneZ < 0, 'oncoming traffic must stay on -Z carriageway');
      const latDist = Math.abs(agents[0].laneZ - agents[1].laneZ);
      const fwdFromFollowerToLeader = computeWrappedForwardDistance(agents[1].x, agents[0].x, 2700, 1);
      const fwdFromLeaderToFollower = computeWrappedForwardDistance(agents[0].x, agents[1].x, 2700, 1);
      const minGap =
        Math.min(fwdFromFollowerToLeader, fwdFromLeaderToFollower) -
        agents[0].halfLength -
        agents[1].halfLength;
      assert.ok(
        latDist >= 32 || minGap >= 23.9,
        `step ${step}: oncoming wrap-seam overlap detected! latDist=${latDist}, minGap=${minGap}`
      );
    }
  });

  it('routes flyover vehicles continuously from below road up the ramp, across deck, and back down to below lane', () => {
    const opts = { deckY: 74, flatHalf: 150, rampHoriz: 170, mergeSpan: 120 };

    // Forward (-X) vehicle approaching on ground lane +48 -> merges to +11 -> climbs +X ramp -> crosses bridge -> descends -X ramp -> rejoins +48
    const fwdGroundPre = computeFlyoverVehiclePose(520, -1, opts);
    assert.equal(fwdGroundPre.y, 0);
    assert.equal(fwdGroundPre.z, 48);

    const fwdMergeMid = computeFlyoverVehiclePose(380, -1, opts);
    assert.equal(fwdMergeMid.y, 0);
    assert.ok(fwdMergeMid.z > 11 && fwdMergeMid.z < 48);

    const fwdClimbMid = computeFlyoverVehiclePose(235, -1, opts);
    assert.ok(fwdClimbMid.y > 30 && fwdClimbMid.y < 44);
    assert.equal(fwdClimbMid.z, 11);
    assert.ok(fwdClimbMid.pitchZ < 0, 'climbing vehicle must pitch nose up');

    const fwdDeck = computeFlyoverVehiclePose(0, -1, opts);
    assert.equal(fwdDeck.y, 74);
    assert.equal(fwdDeck.z, 11);
    assert.equal(fwdDeck.pitchZ, 0);

    const fwdDescendMid = computeFlyoverVehiclePose(-235, -1, opts);
    assert.ok(fwdDescendMid.y > 30 && fwdDescendMid.y < 44);
    assert.equal(fwdDescendMid.z, 11);
    assert.ok(fwdDescendMid.pitchZ > 0, 'descending vehicle must pitch nose down');

    const fwdGroundPost = computeFlyoverVehiclePose(-520, -1, opts);
    assert.equal(fwdGroundPost.y, 0);
    assert.equal(fwdGroundPost.z, 48);

    // Oncoming (+X) vehicle approaching on ground lane -48 -> climbs -X ramp -> crosses bridge -> descends +X ramp -> rejoins -48
    const oncGroundPre = computeFlyoverVehiclePose(-520, 1, opts);
    assert.equal(oncGroundPre.y, 0);
    assert.equal(oncGroundPre.z, -48);

    const oncClimb = computeFlyoverVehiclePose(-235, 1, opts);
    assert.ok(oncClimb.y > 30 && oncClimb.y < 44);
    assert.equal(oncClimb.z, -11);
    assert.ok(oncClimb.pitchZ < 0, 'oncoming climbing vehicle must pitch nose up');

    const oncDescend = computeFlyoverVehiclePose(235, 1, opts);
    assert.ok(oncDescend.y > 30 && oncDescend.y < 44);
    assert.equal(oncDescend.z, -11);
    assert.ok(oncDescend.pitchZ > 0, 'oncoming descending vehicle must pitch nose down');

    const oncGroundPost = computeFlyoverVehiclePose(520, 1, opts);
    assert.equal(oncGroundPost.y, 0);
    assert.equal(oncGroundPost.z, -48);
  });
});


