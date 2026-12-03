import * as THREE from 'three';

export function createAsphaltTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#334155';
  ctx.fillRect(0, 0, 512, 512);

  // Subtle mineral aggregate grain
  for (let i = 0; i < 6500; i++) {
    const x = (i * 73) % 512;
    const y = (i * 197 + Math.floor(i / 7) * 13) % 512;
    const v = 42 + (i % 28);
    ctx.fillStyle = `rgb(${v}, ${v + 8}, ${v + 18})`;
    ctx.fillRect(x, y, 2, 2);
  }

  // Subtle highway concrete expansion joints
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.28)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 256);
  ctx.lineTo(512, 256);
  ctx.moveTo(256, 0);
  ctx.lineTo(256, 512);
  ctx.stroke();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(28, 12);
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createRadialGradient(128, 64, 16, 128, 64, 118);
  grad.addColorStop(0, 'rgba(15, 23, 42, 0.58)');
  grad.addColorStop(0.65, 'rgba(15, 23, 42, 0.25)');
  grad.addColorStop(1, 'rgba(15, 23, 42, 0)');

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 128);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createPharmaCrateTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 256);

  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(0, 0, 256, 22);
  ctx.fillRect(0, 234, 256, 22);

  ctx.fillStyle = '#0284c7';
  ctx.fillRect(18, 42, 220, 44);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(36, 52, 8, 24);
  ctx.fillRect(28, 60, 24, 8);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('PHARMA COLD', 66, 63);
  ctx.font = '12px monospace';
  ctx.fillText('BIOLOGICS · 2-8°C', 66, 79);

  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 2;
  ctx.strokeRect(20, 102, 216, 112);

  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 14px monospace';
  ctx.fillText('LOT #HYD-8842', 32, 130);
  ctx.fillStyle = '#475569';
  ctx.font = '12px sans-serif';
  ctx.fillText('KEEP REFRIGERATED', 32, 152);
  ctx.fillText('DO NOT FREEZE', 32, 170);

  ctx.fillStyle = '#0f172a';
  for (let i = 0; i < 36; i++) {
    const w = i % 3 === 0 ? 3 : 1.5;
    ctx.fillRect(32 + i * 5, 184, w, 20);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createContainerWallTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 512, 256);

  // Corrugated reefer panel seams
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 2;
  for (let x = 0; x <= 512; x += 48) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 256);
    ctx.stroke();
  }

  // Corporate R&C Logistics navy & sky-blue express striping
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 152, 512, 16);
  ctx.fillStyle = '#0284c7';
  ctx.fillRect(0, 170, 512, 8);
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(0, 180, 512, 4);

  // Geometric R&C emblem badge
  ctx.fillStyle = '#0284c7';
  ctx.fillRect(28, 66, 62, 62);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 3;
  ctx.strokeRect(28, 66, 62, 62);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText('R&C', 34, 106);

  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('R&C LOGISTICS', 108, 102);
  ctx.fillStyle = '#0284c7';
  ctx.font = 'bold 14px monospace';
  ctx.fillText('COLD CHAIN · PHARMA EXPRESS (2–8°C)', 110, 130);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createCabLogisticsBadgeTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, 512, 128);

  ctx.fillStyle = '#0284c7';
  ctx.fillRect(0, 0, 512, 14);
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(0, 114, 512, 14);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 42px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('R&C LOGISTICS', 256, 70);

  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 16px monospace';
  ctx.fillText('HYDERABAD COLD CORRIDOR', 256, 98);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createBuildingFacadeTexture(
  maxAnisotropy: number,
  variant: 'glass' | 'commercial' | 'hospital'
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  const bg =
    variant === 'glass'
      ? '#1e3a5f'
      : variant === 'hospital'
      ? '#f1f5f9'
      : '#cbd5e1';
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 256, 512);

  // Architectural floor bands
  const rows = 16;
  const cols = 6;
  const padX = 12;
  const padY = 12;
  const cellW = (256 - padX * 2) / cols;
  const cellH = (512 - padY * 2) / rows;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lit = (r * 7 + c * 11) % 5 !== 0;
      if (variant === 'glass') {
        ctx.fillStyle = lit ? '#7dd3fc' : '#0f2942';
      } else if (variant === 'hospital') {
        ctx.fillStyle = lit ? '#93c5fd' : '#475569';
      } else {
        ctx.fillStyle = lit ? '#bae6fd' : '#334155';
      }
      ctx.fillRect(
        padX + c * cellW + 4,
        padY + r * cellH + 5,
        cellW - 8,
        cellH - 10
      );
    }

    // Spandrel horizontal divider
    ctx.fillStyle = variant === 'glass' ? '#0f172a' : '#94a3b8';
    ctx.fillRect(0, padY + r * cellH, 256, 3);
  }

  if (variant === 'hospital') {
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(114, 18, 28, 8);
    ctx.fillRect(124, 8, 8, 28);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createHighwayGantryTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#065f46';
  ctx.fillRect(0, 0, 512, 128);

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, 496, 112);

  ctx.fillStyle = '#fde047';
  ctx.font = 'bold 20px monospace';
  ctx.fillText('PVNR EXPY · HYDERABAD', 28, 42);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText('HITEC CITY  |  JUBILEE HILLS  |  ORR', 28, 88);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createDynamicGantryTexture(maxAnisotropy: number): {
  texture: THREE.CanvasTexture;
  draw: (streetName: string, subtitle?: string) => void;
} {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;

  const draw = (streetName: string, subtitle = 'GOOGLE STREET VIEW · 3D CORRIDOR') => {
    ctx.fillStyle = '#065f46';
    ctx.fillRect(0, 0, 512, 128);

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 4;
    ctx.strokeRect(8, 8, 496, 112);

    ctx.fillStyle = '#fde047';
    ctx.font = 'bold 18px monospace';
    ctx.fillText(subtitle.slice(0, 40), 26, 42);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 25px sans-serif';
    ctx.fillText((streetName || 'HITEC CITY · ORR CORRIDOR').slice(0, 32), 26, 88);

    texture.needsUpdate = true;
  };

  draw('PVNR EXPY · HITEC CITY · ORR');
  return { texture, draw };
}

export function createStreetViewReticleTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 256, 256);

  // Outer Google Street View translucent white ring
  ctx.beginPath();
  ctx.arc(128, 128, 114, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.lineWidth = 10;
  ctx.stroke();

  // Inner sky-blue glow ring
  ctx.beginPath();
  ctx.arc(128, 128, 96, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
  ctx.lineWidth = 5;
  ctx.stroke();

  // Soft center fill
  const grad = ctx.createRadialGradient(128, 128, 10, 128, 128, 112);
  grad.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0.04)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(128, 128, 112, 0, Math.PI * 2);
  ctx.fill();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createGatewayScreenTexture(): {
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  draw: (
    tempC: number,
    critical: boolean,
    doorTampered: boolean,
    callsign?: string
  ) => void;
} {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  const draw = (
    tempC: number,
    critical: boolean,
    doorTampered: boolean,
    callsign = 'GW-001'
  ) => {
    ctx.fillStyle = critical ? '#450a0a' : '#091526';
    ctx.fillRect(0, 0, 256, 128);

    ctx.strokeStyle = critical ? '#ef4444' : '#0ea5e9';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 120);

    ctx.fillStyle = critical ? '#fca5a5' : '#7dd3fc';
    ctx.font = 'bold 15px monospace';
    ctx.fillText(callsign, 18, 28);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 38px monospace';
    ctx.fillText(Number.isNaN(tempC) ? '--.-°C' : `${tempC.toFixed(1)}°C`, 18, 76);

    ctx.fillStyle = doorTampered ? '#ef4444' : critical ? '#fbbf24' : '#34d399';
    ctx.font = 'bold 15px monospace';
    ctx.fillText(
      doorTampered ? 'DOOR TAMPER!' : critical ? 'TEMP ALERT!' : 'LINK OK · SEALED',
      18,
      108
    );

    texture.needsUpdate = true;
  };

  draw(4.5, false, false);
  return { canvas, texture, draw };
}

export function createSkyGradientTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0.0, '#075985'); // Deep azure zenith
  grad.addColorStop(0.28, '#0284c7'); // Crisp mid-sky blue
  grad.addColorStop(0.47, '#7dd3fc'); // Bright horizon sky
  grad.addColorStop(0.52, '#fef3c7'); // Warm sunlit horizon haze
  grad.addColorStop(0.58, '#bae6fd'); // Lower atmospheric bounce
  grad.addColorStop(1.0, '#64748b'); // Ground hemisphere base

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 512);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createFlyoverParapetTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  // Cast concrete parapet base
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, 0, 512, 128);

  // Top safety amber-yellow & charcoal chevron warning band (inspired by PVNR/ORR flyovers)
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(0, 0, 512, 36);

  ctx.fillStyle = '#1e293b';
  for (let x = -32; x < 544; x += 48) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + 22, 0);
    ctx.lineTo(x + 6, 36);
    ctx.lineTo(x - 16, 36);
    ctx.closePath();
    ctx.fill();
  }

  // Concrete expansion joints
  ctx.strokeStyle = 'rgba(71, 85, 105, 0.45)';
  ctx.lineWidth = 3;
  for (let x = 0; x <= 512; x += 128) {
    ctx.beginPath();
    ctx.moveTo(x, 36);
    ctx.lineTo(x, 128);
    ctx.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.repeat.set(12, 1);
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createBillboardTexture(
  maxAnisotropy: number,
  variant: 0 | 1 | 2
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  if (variant === 0) {
    const grad = ctx.createLinearGradient(0, 0, 512, 256);
    grad.addColorStop(0, '#0f172a');
    grad.addColorStop(1, '#0369a1');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(0, 0, 512, 14);
    ctx.fillRect(0, 242, 512, 14);

    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 18px monospace';
    ctx.fillText('NATIONWIDE PHARMA & REEFER FLEET', 28, 62);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 46px sans-serif';
    ctx.fillText('R&C LOGISTICS', 28, 128);

    ctx.fillStyle = '#e0f2fe';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText('2°C – 8°C PRECISION COLD CHAIN', 28, 174);

    ctx.fillStyle = '#fbbf24';
    ctx.font = 'bold 16px monospace';
    ctx.fillText('24/7 LIVE TELEMETRY · HYDERABAD HUB', 28, 214);
  } else if (variant === 1) {
    const grad = ctx.createLinearGradient(0, 0, 512, 256);
    grad.addColorStop(0, '#064e3b');
    grad.addColorStop(1, '#047857');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 256);

    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 6;
    ctx.strokeRect(12, 12, 488, 232);

    ctx.fillStyle = '#a7f3d0';
    ctx.font = 'bold 18px monospace';
    ctx.fillText('GENOME VALLEY -> SHAMSHABAD CARGO', 32, 62);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 38px sans-serif';
    ctx.fillText('ZERO EXCURSION', 32, 122);
    ctx.fillText('BIOLOGICS CORRIDOR', 32, 168);

    ctx.fillStyle = '#fde047';
    ctx.font = 'bold 18px monospace';
    ctx.fillText('GDP CERTIFIED · R&C LOGISTICS', 32, 214);
  } else {
    const grad = ctx.createLinearGradient(0, 0, 512, 256);
    grad.addColorStop(0, '#1e3a8a');
    grad.addColorStop(1, '#1d4ed8');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(24, 24, 464, 208);

    ctx.fillStyle = '#1e3a8a';
    ctx.fillRect(24, 24, 464, 54);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px sans-serif';
    ctx.fillText('EXPRESSWAY SAFETY & FLEET TELEMATICS', 40, 59);

    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 38px sans-serif';
    ctx.fillText('R&C LOGISTICS 24x7', 40, 134);

    ctx.fillStyle = '#0284c7';
    ctx.font = 'bold 21px sans-serif';
    ctx.fillText('LANE DISCIPLINE · SPEED LIMIT 80 KM/H', 40, 180);

    ctx.fillStyle = '#dc2626';
    ctx.font = 'bold 16px monospace';
    ctx.fillText('ORR EMERGENCY HELPLINE · 1033', 40, 212);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createWoodCrateTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#d97706';
  ctx.fillRect(0, 0, 128, 128);

  ctx.strokeStyle = '#92400e';
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, 120, 120);

  ctx.beginPath();
  ctx.moveTo(8, 8);
  ctx.lineTo(120, 120);
  ctx.moveTo(120, 8);
  ctx.lineTo(8, 120);
  ctx.stroke();

  ctx.fillStyle = '#fef3c7';
  ctx.fillRect(28, 50, 72, 26);
  ctx.fillStyle = '#78350f';
  ctx.font = 'bold 13px monospace';
  ctx.fillText('CARGO', 42, 68);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createMetroStopSignTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0c4a6e';
  ctx.fillRect(0, 0, 512, 128);

  ctx.fillStyle = '#0ea5e9';
  ctx.fillRect(0, 0, 512, 14);
  ctx.fillRect(0, 114, 512, 14);

  // Metro 'M' emblem
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(22, 28, 72, 72);
  ctx.fillStyle = '#0284c7';
  ctx.font = 'bold 52px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('M', 58, 82);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('HITEC CITY METRO', 114, 66);

  ctx.fillStyle = '#bae6fd';
  ctx.font = 'bold 16px monospace';
  ctx.fillText('BLUE LINE · PLATFORM 1 & 2 · STOP', 114, 96);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createJunctionSignTexture(
  maxAnisotropy: number,
  title: string,
  subtitle: string
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, 512, 128);

  ctx.strokeStyle = '#facc15';
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, 500, 116);

  ctx.fillStyle = '#fde047';
  ctx.font = 'bold 34px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(title, 256, 62);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = 'bold 18px monospace';
  ctx.fillText(subtitle, 256, 98);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

