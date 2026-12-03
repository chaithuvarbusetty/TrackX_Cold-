export interface TrafficAgentState {
  id: string;
  x: number;
  laneZ: number;
  targetLaneZ: number;
  direction?: -1 | 1; // -1 = forward along -X (+Z lanes), +1 = oncoming along +X (-Z lanes)
  halfLength: number;
  cruiseKmh: number;
  currentKmh: number;
  minTrafficTier: 0 | 1 | 2;
  visible: boolean;
  braking: boolean;
  laneChangeTimer: number;
}

export const FORWARD_EXPRESSWAY_LANES = [144] as const;
export const ONCOMING_EXPRESSWAY_LANES = [-144, -96] as const;
export const EXPRESSWAY_TRAFFIC_LANES = [-144, -96, 144] as const;
export const HERO_DEFAULT_LANE_Z = 96;

export interface FlyoverPoseOptions {
  deckY: number;
  flatHalf: number;
  rampHoriz: number;
  mergeSpan: number;
  groundAbsZ?: number;
  deckAbsZ?: number;
}

export interface FlyoverVehiclePose {
  y: number;
  z: number;
  pitchZ: number;
  yawOffset: number;
  onBridgeOrRamp: boolean;
}

/**
 * Computes continuous ground-to-flyover-to-ground pose for vehicles using the
 * dedicated inner flyover approach/exit lanes (z = ±48 ground -> z = ±11 deck).
 * Vehicles drive smoothly from the below lane onto the ramp, climb to the top
 * deck, descend the far ramp, and rejoin the below lane with zero popping.
 */
export function computeFlyoverVehiclePose(
  localX: number,
  direction: -1 | 1,
  opts: FlyoverPoseOptions
): FlyoverVehiclePose {
  const groundAbsZ = opts.groundAbsZ ?? 48;
  const deckAbsZ = opts.deckAbsZ ?? 11;
  // Forward (-1, moving -X) uses +Z side; Oncoming (+1, moving +X) uses -Z side
  const sideSign = direction === -1 ? 1 : -1;
  const groundZ = sideSign * groundAbsZ;
  const deckZ = sideSign * deckAbsZ;

  const rampEnd = opts.flatHalf + opts.rampHoriz;
  const mergeOuter = rampEnd + opts.mergeSpan;
  const rampAngle = Math.atan2(opts.deckY, opts.rampHoriz);
  const absX = Math.abs(localX);

  if (absX <= opts.flatHalf) {
    return {
      y: opts.deckY,
      z: deckZ,
      pitchZ: 0,
      yawOffset: 0,
      onBridgeOrRamp: true,
    };
  }

  if (absX <= rampEnd) {
    const t = (rampEnd - absX) / opts.rampHoriz; // 0 at ground foot -> 1 at flat bridge edge
    // Climbing when localX sign opposes travel direction (e.g., +X ramp for dir=-1, -X ramp for dir=+1)
    const isClimbing = (direction === -1 && localX > 0) || (direction === 1 && localX < 0);
    return {
      y: t * opts.deckY,
      z: deckZ,
      pitchZ: isClimbing ? -rampAngle : rampAngle,
      yawOffset: 0,
      onBridgeOrRamp: true,
    };
  }

  if (absX <= mergeOuter) {
    // Ground S-curve lateral lane transition between groundZ (±48) and ramp foot deckZ (±11)
    const u = (mergeOuter - absX) / opts.mergeSpan; // 0 on ground outer -> 1 at ramp foot
    const s = 0.5 - 0.5 * Math.cos(Math.PI * u);
    const z = groundZ + (deckZ - groundZ) * s;
    const dsDu = 0.5 * Math.PI * Math.sin(Math.PI * u);
    const duDx = localX >= 0 ? -1 / opts.mergeSpan : 1 / opts.mergeSpan;
    const dzDx = (deckZ - groundZ) * dsDu * duDx;
    // Vehicle facing `direction` turns toward delta-z as it advances in `direction`
    const yawOffset = Math.max(-0.42, Math.min(0.42, -direction * Math.atan(dzDx)));
    return {
      y: 0,
      z,
      pitchZ: 0,
      yawOffset,
      onBridgeOrRamp: false,
    };
  }

  return {
    y: 0,
    z: groundZ,
    pitchZ: 0,
    yawOffset: 0,
    onBridgeOrRamp: false,
  };
}

function resolveAgentDirection(agent: Pick<TrafficAgentState, 'direction' | 'laneZ'>): -1 | 1 {
  if (agent.direction === 1 || agent.direction === -1) return agent.direction;
  return agent.laneZ < 0 ? 1 : -1;
}

/**
 * Computes wrapped forward distance from follower center to leader center
 * along the agent's travel direction (`-1` for -X forward, `+1` for +X oncoming)
 * inside a circular road span [-span/2, +span/2).
 * Positive return means `leader` is ahead of `follower` in the direction of motion.
 */
export function computeWrappedForwardDistance(
  followerX: number,
  leaderX: number,
  loopSpan: number,
  direction: -1 | 1 = -1
): number {
  const raw = direction === -1 ? followerX - leaderX : leaderX - followerX;
  return ((raw % loopSpan) + loopSpan) % loopSpan;
}

function wrapRoadX(x: number, loopSpan: number): number {
  const halfSpan = loopSpan / 2;
  let wrapped = ((x + halfSpan) % loopSpan + loopSpan) % loopSpan - halfSpan;
  if (wrapped >= halfSpan) wrapped -= loopSpan;
  return wrapped;
}

/**
 * Ensures no initial (or newly revealed) vehicles spawn overlapping each other
 * or intruding into the Hero Reefer Truck's exclusive lane (`heroLaneZ`).
 */
export function resolveInitialTrafficSpacing(
  agents: TrafficAgentState[],
  heroHalfLength: number,
  loopSpan: number,
  minBumperGap = 30,
  heroLaneZ = HERO_DEFAULT_LANE_Z
): void {
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      if (!a.visible) continue;
      const dirA = resolveAgentDirection(a);

      // Avoid Hero truck footprint if any agent is near Hero's lane
      if (dirA === -1 && Math.abs(a.laneZ - heroLaneZ) < 28) {
        const distToHero = Math.abs(a.x);
        const minHeroDist = a.halfLength + heroHalfLength + minBumperGap;
        if (distToHero < minHeroDist) {
          a.x = wrapRoadX(a.x >= 0 ? minHeroDist : -minHeroDist, loopSpan);
        }
      }

      for (let j = i + 1; j < agents.length; j++) {
        const b = agents[j];
        if (!b.visible) continue;
        if (Math.abs(a.laneZ - b.laneZ) >= 32) continue;
        const dirB = resolveAgentDirection(b);
        if (dirA !== dirB) continue;

        const minCenterDist = a.halfLength + b.halfLength + minBumperGap;
        const forwardAB = computeWrappedForwardDistance(a.x, b.x, loopSpan, dirA); // b ahead of a
        const forwardBA = computeWrappedForwardDistance(b.x, a.x, loopSpan, dirA); // a ahead of b

        if (forwardAB <= forwardBA && forwardAB < minCenterDist) {
          a.x = wrapRoadX(b.x - dirA * minCenterDist, loopSpan);
        } else if (forwardBA < forwardAB && forwardBA < minCenterDist) {
          b.x = wrapRoadX(a.x - dirA * minCenterDist, loopSpan);
        }
      }
    }
  }
}

function isLaneClearForMerge(
  agent: TrafficAgentState,
  candidateLaneZ: number,
  agents: TrafficAgentState[],
  loopSpan: number,
  heroLaneZ: number
): boolean {
  const dir = resolveAgentDirection(agent);

  // Never allow any traffic vehicle into the Hero Truck's exclusive express lane
  if (Math.abs(candidateLaneZ - heroLaneZ) < 28) {
    return false;
  }

  for (let i = 0; i < agents.length; i++) {
    const other = agents[i];
    if (other.id === agent.id || !other.visible) continue;
    const occupiesLane =
      Math.abs(other.laneZ - candidateLaneZ) < 28 ||
      Math.abs(other.targetLaneZ - candidateLaneZ) < 28;
    if (!occupiesLane) continue;

    const frontGap =
      computeWrappedForwardDistance(agent.x, other.x, loopSpan, dir) -
      agent.halfLength -
      other.halfLength;
    const rearGap =
      computeWrappedForwardDistance(other.x, agent.x, loopSpan, dir) -
      agent.halfLength -
      other.halfLength;

    if (frontGap < 54 || rearGap < 42) {
      return false;
    }
  }
  return true;
}

/**
 * Advances two-way ground traffic agents by `deltaSec` with:
 * 1) Same-direction & merging-lane leader detection (while Hero lane remains strictly exclusive)
 * 2) Safe adjacent-lane overtaking strictly within non-Hero ground lanes
 * 3) Adaptive Cruise Control braking + 8-pass circular hard non-overlap projection
 */
export function stepTrafficVehicles(
  agents: TrafficAgentState[],
  heroSpeedKmh: number,
  heroHalfLength: number,
  trafficSlowdown: number,
  loopSpan: number,
  deltaSec: number,
  prefersReducedMotion = false,
  heroLaneZ = HERO_DEFAULT_LANE_Z
): void {
  if (prefersReducedMotion || deltaSec <= 0) return;

  const heroWorldSpeed = (heroSpeedKmh / 3.6) * 5.2;
  const minHardGap = 24;

  // Step 1: Evaluate leaders, lane-change opportunities, and target speeds
  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    if (!agent.visible) continue;

    const dir = resolveAgentDirection(agent);
    agent.laneChangeTimer = Math.max(0, agent.laneChangeTimer - deltaSec);
    const desiredCruiseKmh = agent.cruiseKmh * trafficSlowdown;
    let targetKmh = desiredCruiseKmh;
    let braking = false;

    let nearestLeaderGap = Infinity;
    let nearestLeaderKmh = desiredCruiseKmh;

    for (let j = 0; j < agents.length; j++) {
      if (i === j) continue;
      const other = agents[j];
      if (!other.visible) continue;
      if (resolveAgentDirection(other) !== dir) continue;

      const sameCorridorLane =
        Math.abs(other.laneZ - agent.laneZ) < 32 ||
        Math.abs(other.targetLaneZ - agent.laneZ) < 32 ||
        Math.abs(other.laneZ - agent.targetLaneZ) < 32 ||
        Math.abs(other.targetLaneZ - agent.targetLaneZ) < 32;
      if (!sameCorridorLane) continue;

      const forwardDist = computeWrappedForwardDistance(agent.x, other.x, loopSpan, dir);
      const bumperGap = forwardDist - agent.halfLength - other.halfLength;
      if (forwardDist > 0.5 && bumperGap < nearestLeaderGap) {
        nearestLeaderGap = bumperGap;
        nearestLeaderKmh = other.currentKmh;
      }
    }

    if (
      dir === -1 &&
      (Math.abs(agent.laneZ - heroLaneZ) < 28 || Math.abs(agent.targetLaneZ - heroLaneZ) < 28)
    ) {
      const forwardDistHero = computeWrappedForwardDistance(agent.x, 0, loopSpan, -1);
      const heroGap = forwardDistHero - agent.halfLength - heroHalfLength;
      if (forwardDistHero > 0.5 && heroGap < nearestLeaderGap) {
        nearestLeaderGap = heroGap;
        nearestLeaderKmh = heroSpeedKmh;
      }
    }

    const desiredSafeGap = 40 + agent.currentKmh * 0.48;
    if (nearestLeaderGap < desiredSafeGap) {
      const isCurrentlyChangingLane = Math.abs(agent.targetLaneZ - agent.laneZ) > 1.5;
      if (
        !isCurrentlyChangingLane &&
        agent.laneChangeTimer <= 0 &&
        desiredCruiseKmh > nearestLeaderKmh + 6 &&
        nearestLeaderGap < desiredSafeGap * 0.92
      ) {
        let chosenLane: number | null = null;
        let bestLaneScore = Infinity;
        const candidatePool =
          dir === -1 ? FORWARD_EXPRESSWAY_LANES : ONCOMING_EXPRESSWAY_LANES;

        for (const candZ of candidatePool) {
          const laneDiff = Math.abs(candZ - agent.laneZ);
          if (laneDiff < 20 || laneDiff > 64) continue;
          if (isLaneClearForMerge(agent, candZ, agents, loopSpan, heroLaneZ)) {
            if (laneDiff < bestLaneScore) {
              bestLaneScore = laneDiff;
              chosenLane = candZ;
            }
          }
        }

        if (chosenLane !== null) {
          agent.targetLaneZ = chosenLane;
          agent.laneChangeTimer = 3.2;
        }
      }

      if (nearestLeaderGap <= minHardGap * 1.15) {
        targetKmh = Math.max(0, Math.min(desiredCruiseKmh, nearestLeaderKmh * 0.85));
        braking = true;
      } else {
        const factor = (nearestLeaderGap - minHardGap) / Math.max(1, desiredSafeGap - minHardGap);
        targetKmh = Math.min(
          desiredCruiseKmh,
          nearestLeaderKmh + (desiredCruiseKmh - nearestLeaderKmh) * Math.max(0, Math.min(1, factor))
        );
        if (targetKmh < agent.currentKmh - 2) braking = true;
      }
    }

    const accelRate = braking ? 55 : 22;
    if (agent.currentKmh > targetKmh) {
      agent.currentKmh = Math.max(targetKmh, agent.currentKmh - accelRate * deltaSec);
    } else {
      agent.currentKmh = Math.min(targetKmh, agent.currentKmh + accelRate * deltaSec);
    }
    agent.braking = braking;

    const dz = agent.targetLaneZ - agent.laneZ;
    if (Math.abs(dz) > 0.1) {
      const maxLatStep = 36 * deltaSec;
      agent.laneZ += Math.sign(dz) * Math.min(Math.abs(dz), maxLatStep);
    }

    const tvWorldSpeed = (agent.currentKmh / 3.6) * 5.2;
    const relVx = heroWorldSpeed + dir * tvWorldSpeed;
    agent.x = wrapRoadX(agent.x + relVx * deltaSec, loopSpan);
  }

  // Step 2: 8-pass pairwise circular non-overlap projection across ALL laterally overlapping pairs
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      if (!a.visible) continue;
      const dirA = resolveAgentDirection(a);

      if (dirA === -1 && Math.abs(a.laneZ - heroLaneZ) < 28) {
        const distToHero = Math.abs(a.x);
        const minHeroDist = a.halfLength + heroHalfLength + minHardGap;
        if (distToHero < minHeroDist) {
          a.x = wrapRoadX(a.x >= 0 ? minHeroDist : -minHeroDist, loopSpan);
          a.currentKmh = Math.min(a.currentKmh, heroSpeedKmh);
          a.braking = true;
        }
      }

      for (let j = i + 1; j < agents.length; j++) {
        const b = agents[j];
        if (!b.visible) continue;
        if (Math.abs(a.laneZ - b.laneZ) >= 32) continue;
        if (resolveAgentDirection(b) !== dirA) continue;

        const minCenterDist = a.halfLength + b.halfLength + minHardGap;
        const fwdAB = computeWrappedForwardDistance(a.x, b.x, loopSpan, dirA); // b ahead of a
        const fwdBA = computeWrappedForwardDistance(b.x, a.x, loopSpan, dirA); // a ahead of b

        if (fwdAB <= fwdBA && fwdAB < minCenterDist) {
          a.x = wrapRoadX(b.x - dirA * minCenterDist, loopSpan);
          a.currentKmh = Math.min(a.currentKmh, b.currentKmh);
          a.braking = true;
        } else if (fwdBA < fwdAB && fwdBA < minCenterDist) {
          b.x = wrapRoadX(a.x - dirA * minCenterDist, loopSpan);
          b.currentKmh = Math.min(b.currentKmh, a.currentKmh);
          b.braking = true;
        }
      }
    }
  }
}
