'use client';

import clsx from 'clsx';
import Link from 'next/link';
import { REGIONS, REGION_IDS, type Region } from '@homelab/shared';

/** A token mixed into a base surface — every colour in the world comes from the theme. */
function mix(token: string, percent: number, base = 'panel'): string {
  return `color-mix(in oklab, var(--color-${token}) ${percent}%, var(--color-${base}))`;
}

const REGION_HREF: Record<Region, string> = {
  MIND: '/momentum/mind',
  KNOWLEDGE: '/momentum/learn',
  STRENGTH: '/momentum/world#STRENGTH',
  CAREER: '/momentum/career',
  HAPPINESS: '/momentum/happiness',
};

/**
 * The world that grows as you do (spec §2). One panorama, five regions, each
 * gaining landmarks as its stage rises (0–5). Stages only ever go up — a
 * missed day never removes a tree.
 */
export function World({
  regions,
  hour,
  compact = false,
  className,
}: {
  regions: { region: Region; stage: number; xp?: number; progress?: number }[];
  hour: number;
  compact?: boolean;
  className?: string;
}) {
  const stage = (region: Region) => regions.find((entry) => entry.region === region)?.stage ?? 0;
  const night = hour >= 19 || hour < 6;
  const dusk = (hour >= 17 && hour < 19) || (hour >= 6 && hour < 8);
  const W = 1200;
  const H = 340;
  return (
    <div className={clsx('relative overflow-hidden rounded-[24px] border border-line-bright/50', className)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={`Your world: ${REGION_IDS.map((region) => `${REGIONS[region].name} stage ${stage(region)}`).join(', ')}`}>
        <defs>
          <linearGradient id="mo-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={night ? mix('ink', 100) : dusk ? mix('state-cancelled', 30, 'ink') : mix('signal', 28, 'panel')} />
            <stop offset="0.75" stopColor={night ? mix('category-ai', 18, 'ink') : dusk ? mix('state-failed', 22, 'panel') : mix('signal', 10, 'panel-raised')} />
            <stop offset="1" stopColor={mix('panel-raised', 100)} />
          </linearGradient>
          <linearGradient id="mo-sea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={mix('category-network', 45)} />
            <stop offset="1" stopColor={mix('category-network', 22, 'ink')} />
          </linearGradient>
          <radialGradient id="mo-sun" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor={mix('state-cancelled', night ? 70 : 90, 'panel-raised')} />
            <stop offset="1" stopColor={mix('state-cancelled', 0, 'panel')} stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect width={W} height={H} fill="url(#mo-sky)" />
        {night ? (
          <g>
            {Array.from({ length: 40 }, (_, index) => (
              <circle key={index} className="mo-twinkle" style={{ animationDelay: `${(index * 311) % 3600}ms` }} cx={(index * 97) % W} cy={(index * 53) % 150} r={index % 5 === 0 ? 1.6 : 0.9} fill={mix('state-cancelled', 60, 'panel-raised')} />
            ))}
          </g>
        ) : null}
        <circle cx={night ? 1040 : 980} cy={night ? 70 : 80} r={night ? 70 : 110} fill="url(#mo-sun)" />
        {/* Warm, from the theme's own amber: reads on a dark sky and on a light theme's pale one. */}
        <circle cx={night ? 1040 : 980} cy={night ? 70 : 80} r={night ? 18 : 26} fill={mix('state-cancelled', night ? 55 : 85, night ? 'panel-raised' : 'text')} />
        {!night ? (
          <g className="mo-drift" opacity="0.7">
            <Cloud x={180} y={70} />
            <Cloud x={620} y={50} scale={0.8} />
            <Cloud x={860} y={110} scale={0.6} />
          </g>
        ) : null}

        {/* Far hills that tie the regions into one land. */}
        <path d={`M0 230 C 120 190, 220 205, 330 215 S 560 180, 700 200 S 900 210, 960 205 L 960 ${H} L 0 ${H} Z`} fill={mix('state-completed', 14, 'panel-raised')} />

        <MindValley x={0} stage={stage('MIND')} />
        <KnowledgeKingdom x={240} stage={stage('KNOWLEDGE')} />
        <StrengthMountains x={480} stage={stage('STRENGTH')} />
        <CareerCity x={720} stage={stage('CAREER')} night={night} />
        <HappinessIsland x={960} stage={stage('HAPPINESS')} night={night} />
      </svg>
      {compact ? null : (
        <div className="grid grid-cols-5 border-t border-line-bright/40 bg-panel/70">
          {REGION_IDS.map((region) => {
            const entry = regions.find((item) => item.region === region);
            const spec = REGIONS[region];
            return (
              <Link key={region} href={REGION_HREF[region]} className="group min-w-0 px-2 py-2 text-center transition-colors hover:bg-panel-raised/70 sm:px-3">
                <div className="truncate text-[11px] font-semibold text-text sm:text-xs">{spec.name}</div>
                <div className="mx-auto mt-1 h-1 max-w-24 overflow-hidden rounded-full bg-line">
                  <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${Math.round((entry?.progress ?? 0) * 100)}%`, background: `var(--color-${spec.tone})` }} />
                </div>
                <div className="mt-0.5 hidden truncate text-[10px] text-text-faint sm:block">{spec.stages[entry?.stage ?? 0]}</div>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Cloud({ x, y, scale = 1 }: { x: number; y: number; scale?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`} fill={mix('text', 70, 'panel-raised')}>
      <ellipse cx="0" cy="0" rx="46" ry="14" />
      <ellipse cx="-18" cy="-8" rx="22" ry="16" />
      <ellipse cx="14" cy="-12" rx="26" ry="18" />
    </g>
  );
}

function Tree({ x, y, s = 1, token = 'state-completed' }: { x: number; y: number; s?: number; token?: string }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      <rect x="-2" y="-4" width="4" height="14" fill={mix('category-publishing', 45, 'ink')} />
      <circle cx="0" cy="-14" r="13" fill={mix(token, 55, 'ink')} />
      <circle cx="-6" cy="-18" r="8" fill={mix(token, 70)} />
    </g>
  );
}

function Lantern({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect x="-1" y="0" width="2" height="22" fill={mix('text-faint', 60, 'ink')} />
      <rect x="-5" y="-9" width="10" height="11" rx="3" fill={mix('state-cancelled', 85, 'text')} />
      <circle cx="0" cy="-4" r="12" fill={mix('state-cancelled', 40, 'panel')} opacity="0.35" />
    </g>
  );
}

function Flower({ x, y, token }: { x: number; y: number; token: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect x="-0.6" y="0" width="1.2" height="8" fill={mix('state-completed', 60, 'ink')} />
      <circle cx="0" cy="-1" r="3" fill={mix(token, 85, 'text')} />
    </g>
  );
}

function MindValley({ x, stage }: { x: number; stage: number }) {
  const ground = mix('category-ai', 30, 'panel');
  return (
    <g transform={`translate(${x} 0)`}>
      <path d="M0 250 C 60 228, 160 228, 240 246 L 240 340 L 0 340 Z" fill={ground} />
      <path d="M0 272 C 80 258, 170 262, 240 270 L 240 340 L 0 340 Z" fill={mix('category-ai', 18, 'panel-raised')} />
      {stage >= 1 ? (
        <g>
          <ellipse cx="110" cy="292" rx="52" ry="11" fill="url(#mo-sea)" />
          <Flower x={88} y={288} token="category-ai" />
          <Flower x={124} y={290} token="state-waiting" />
          <Flower x={108} y={286} token="category-generation" />
        </g>
      ) : (
        <ellipse cx="110" cy="296" rx="26" ry="5" fill={mix('category-network', 25)} />
      )}
      {stage >= 2 ? (
        <g>
          <path d="M30 330 C 70 310, 140 312, 210 300" fill="none" stroke={mix('text-faint', 50)} strokeWidth="5" strokeDasharray="2 7" strokeLinecap="round" />
          <Lantern x={46} y={286} />
          <Lantern x={194} y={278} />
        </g>
      ) : null}
      {stage >= 3 ? (
        <g>
          <Tree x={24} y={262} token="category-ai" />
          <Tree x={210} y={256} s={0.9} token="state-waiting" />
          {[150, 160, 170, 60, 70].map((px, index) => (
            <Flower key={px} x={px} y={312 - (index % 2) * 4} token={index % 2 ? 'category-generation' : 'category-ai'} />
          ))}
        </g>
      ) : null}
      {stage >= 4 ? (
        <g transform="translate(150 236)">
          <path d="M-30 0 L 0 -22 L 30 0 Z" fill={mix('category-ai', 75, 'ink')} />
          <rect x="-24" y="0" width="4" height="22" fill={mix('category-publishing', 50, 'ink')} />
          <rect x="20" y="0" width="4" height="22" fill={mix('category-publishing', 50, 'ink')} />
          <rect x="-28" y="22" width="56" height="4" fill={mix('text-faint', 40, 'ink')} />
        </g>
      ) : null}
      {stage >= 5 ? (
        <g>
          <Tree x={70} y={246} s={1.2} token="category-generation" />
          <circle cx="110" cy="190" r="34" fill={mix('category-ai', 25, 'panel')} opacity="0.35" className="mo-twinkle" />
        </g>
      ) : null}
    </g>
  );
}

function KnowledgeKingdom({ x, stage }: { x: number; stage: number }) {
  const stone = mix('category-network', 40, 'ink');
  return (
    <g transform={`translate(${x} 0)`}>
      <path d="M0 246 C 70 236, 170 238, 240 244 L 240 340 L 0 340 Z" fill={mix('category-network', 26, 'panel')} />
      {stage >= 1 ? (
        <g transform="translate(60 268)">
          <path d="M-22 0 L 0 -26 L 22 0 Z" fill={mix('state-cancelled', 70, 'panel')} />
          <path d="M-4 0 L 0 -8 L 4 0 Z" fill={mix('ink', 100)} />
        </g>
      ) : (
        <circle cx="60" cy="262" r="3" fill={mix('text-faint', 50)} />
      )}
      {stage >= 2 ? (
        <g transform="translate(132 270)">
          <rect x="-34" y="-34" width="68" height="34" fill={stone} />
          <path d="M-40 -34 L 0 -54 L 40 -34 Z" fill={mix('category-network', 65, 'ink')} />
          {[-22, -8, 6, 20].map((cx) => (
            <rect key={cx} x={cx - 3} y="-28" width="6" height="26" fill={mix('category-network', 25, 'panel')} />
          ))}
        </g>
      ) : null}
      {stage >= 3 ? (
        <g transform="translate(196 270)">
          <rect x="-12" y="-72" width="24" height="72" fill={mix('category-network', 55, 'ink')} />
          <path d="M-16 -72 L 0 -92 L 16 -72 Z" fill={mix('signal', 60, 'ink')} />
          <rect x="-4" y="-60" width="8" height="10" fill={mix('state-cancelled', 80, 'text')} />
        </g>
      ) : null}
      {stage >= 4 ? (
        <g transform="translate(70 230)">
          <rect x="-14" y="0" width="28" height="22" fill={stone} />
          <path d="M-18 0 A 18 18 0 0 1 18 0 Z" fill={mix('text-faint', 70, 'panel')} />
          <rect x="2" y="-20" width="5" height="18" rx="2" transform="rotate(35 4 -10)" fill={mix('text', 70, 'ink')} />
        </g>
      ) : null}
      {stage >= 5 ? (
        <g>
          <path d="M0 340 L 0 300 L 240 300 L 240 340 Z" fill={mix('category-network', 34, 'panel-raised')} />
          {[20, 50, 80, 110, 140, 170, 200, 230].map((px) => (
            <rect key={px} x={px - 4} y={292} width="8" height="10" fill={stone} />
          ))}
          <path d="M120 150 L 123 158 L 131 158 L 125 163 L 127 171 L 120 166 L 113 171 L 115 163 L 109 158 L 117 158 Z" fill={mix('state-cancelled', 85, 'text')} className="mo-twinkle" />
        </g>
      ) : null}
    </g>
  );
}

function StrengthMountains({ x, stage }: { x: number; stage: number }) {
  return (
    <g transform={`translate(${x} 0)`}>
      <path d="M-10 250 L 70 120 L 120 190 L 170 96 L 250 250 Z" fill={mix('state-completed', 24, 'ink')} />
      <path d="M140 150 L 170 96 L 196 145 L 182 140 L 170 150 L 156 142 Z" fill={mix('text', 85, 'panel')} />
      <path d="M50 152 L 70 120 L 88 148 L 78 144 L 68 150 Z" fill={mix('text', 75, 'panel')} />
      <path d="M0 252 C 70 240, 170 240, 240 250 L 240 340 L 0 340 Z" fill={mix('state-completed', 30, 'panel')} />
      {stage >= 1 ? <path d="M30 330 C 60 300, 90 280, 110 250 S 150 190, 168 150" fill="none" stroke={mix('category-publishing', 55, 'panel')} strokeWidth="3" strokeDasharray="5 5" strokeLinecap="round" /> : null}
      {stage >= 2 ? (
        <g transform="translate(60 300)">
          <rect x="-18" y="-4" width="36" height="4" fill={mix('category-publishing', 50, 'ink')} />
          <rect x="-16" y="-14" width="4" height="10" fill={mix('text-faint', 60, 'ink')} />
          <rect x="12" y="-14" width="4" height="10" fill={mix('text-faint', 60, 'ink')} />
          <rect x="-20" y="-12" width="40" height="3" fill={mix('text', 60, 'ink')} />
        </g>
      ) : null}
      {stage >= 3 ? (
        <g transform="translate(190 290)">
          <rect x="-16" y="-20" width="32" height="20" fill={mix('category-publishing', 45, 'ink')} />
          <path d="M-20 -20 L 0 -36 L 20 -20 Z" fill={mix('state-failed', 45, 'ink')} />
          <rect x="-4" y="-12" width="8" height="12" fill={mix('state-cancelled', 70, 'text')} />
          <Tree x={-34} y={0} s={0.8} />
          <Tree x={34} y={4} s={0.7} />
        </g>
      ) : null}
      {stage >= 4 ? <path d="M110 250 C 130 220, 150 180, 168 150" fill="none" stroke={mix('state-cancelled', 70, 'panel')} strokeWidth="3" strokeLinecap="round" /> : null}
      {stage >= 5 ? (
        <g transform="translate(170 96)">
          <rect x="-1" y="-30" width="2.5" height="30" fill={mix('text', 70, 'ink')} />
          <path d="M1.5 -30 L 22 -24 L 1.5 -17 Z" fill={mix('state-failed', 85, 'text')} className="mo-bob" />
        </g>
      ) : null}
    </g>
  );
}

function CareerCity({ x, stage, night }: { x: number; stage: number; night: boolean }) {
  const lit = (token: string) => (night ? mix('state-cancelled', 85, 'text') : mix(token, 30, 'panel-raised'));
  const building = (bx: number, w: number, h: number, token: string, key: string) => (
    <g key={key} transform={`translate(${bx} 270)`}>
      <rect x={0} y={-h} width={w} height={h} fill={mix(token, 45, 'ink')} />
      {Array.from({ length: Math.floor(h / 14) }, (_, row) =>
        Array.from({ length: Math.max(1, Math.floor(w / 10)) }, (_, col) => (
          <rect key={`${row}-${col}`} x={4 + col * 10} y={-h + 6 + row * 14} width="4" height="6" fill={(row + col) % 3 === 0 ? lit(token) : mix(token, 20, 'ink')} />
        )),
      )}
    </g>
  );
  const towers: [number, number, number, string][] = [
    [20, 34, 50, 'signal'],
    [62, 28, 80, 'category-network'],
    [96, 40, 120, 'signal'],
    [142, 30, 96, 'category-ai'],
    [178, 36, 150, 'signal'],
    [8, 24, 110, 'category-network'],
  ];
  const shown = stage === 0 ? 0 : stage === 1 ? 1 : stage === 2 ? 2 : stage === 3 ? 4 : stage === 4 ? 5 : 6;
  return (
    <g transform={`translate(${x} 0)`}>
      <path d="M0 252 C 70 246, 170 246, 240 252 L 240 340 L 0 340 Z" fill={mix('signal', 18, 'panel')} />
      {stage === 0 ? <rect x="70" y="262" width="80" height="6" rx="3" fill={mix('text-faint', 30)} /> : null}
      {towers.slice(0, shown).map(([bx, w, h, token], index) => building(bx, w, stage >= 5 && index === 4 ? h + 40 : h, token, `${index}`))}
      {stage >= 5 ? <circle cx="196" cy="62" r="3" fill={mix('state-failed', 85, 'text')} className="mo-twinkle" /> : null}
      {stage >= 3 ? <rect x="0" y="270" width="240" height="6" fill={mix('text-faint', 40, 'ink')} /> : null}
    </g>
  );
}

function HappinessIsland({ x, stage, night }: { x: number; stage: number; night: boolean }) {
  return (
    <g transform={`translate(${x} 0)`}>
      <rect x="0" y="246" width="240" height="94" fill="url(#mo-sea)" />
      {[262, 284, 306].map((y, index) => (
        <path key={y} d={`M${10 + index * 20} ${y} q 10 -4 20 0 t 20 0`} fill="none" stroke={mix('text', 40, 'panel')} strokeWidth="1.5" opacity="0.6" className="mo-drift" />
      ))}
      <ellipse cx="120" cy="290" rx={stage >= 3 ? 104 : stage >= 1 ? 80 : 44} ry={stage >= 3 ? 26 : 18} fill={mix('state-cancelled', 55, 'panel')} />
      {stage >= 1 ? (
        <g transform="translate(90 284)">
          <path d="M0 0 C 2 -20, 6 -40, 2 -56" fill="none" stroke={mix('category-publishing', 60, 'ink')} strokeWidth="4" />
          {[-40, -10, 20, 50].map((angle) => (
            <path key={angle} d="M2 -56 q 18 -6 30 6" fill="none" stroke={mix('state-completed', 70, 'ink')} strokeWidth="5" strokeLinecap="round" transform={`rotate(${angle} 2 -56)`} />
          ))}
        </g>
      ) : null}
      {stage >= 2 ? (
        <g transform="translate(150 282)">
          <rect x="-14" y="-16" width="28" height="16" fill={mix('category-generation', 55, 'panel')} />
          <path d="M-18 -16 L 18 -16 L 14 -24 L -14 -24 Z" fill={mix('state-failed', 55, 'panel')} />
          <rect x="-4" y="-10" width="8" height="10" fill={night ? mix('state-cancelled', 85, 'text') : mix('ink', 60)} />
        </g>
      ) : null}
      {stage >= 3 ? (
        <g transform="translate(46 286)">
          <rect x="-12" y="-14" width="24" height="14" fill={mix('category-ai', 50, 'panel')} />
          <path d="M-14 -14 L 0 -24 L 14 -14 Z" fill={mix('category-ai', 70, 'ink')} />
          <circle cx="0" cy="-7" r="3" fill={mix('state-cancelled', 80, 'text')} />
        </g>
      ) : null}
      {stage >= 4 ? (
        <g transform="translate(206 282)">
          <path d="M-7 0 L -4 -46 L 4 -46 L 7 0 Z" fill={mix('text', 85, 'panel')} />
          <rect x="-5" y="-30" width="10" height="5" fill={mix('state-failed', 70, 'panel')} />
          <rect x="-5" y="-14" width="10" height="5" fill={mix('state-failed', 70, 'panel')} />
          <rect x="-6" y="-54" width="12" height="8" fill={mix('state-cancelled', 85, 'text')} />
          {night ? <path d="M0 -50 L -60 -66 L -60 -34 Z" fill={mix('state-cancelled', 50, 'panel')} opacity="0.35" /> : null}
        </g>
      ) : null}
      {stage >= 5 ? (
        <g>
          <path d="M20 316 q 12 -10 24 0 l -4 6 h -16 z" fill={mix('category-publishing', 60, 'ink')} className="mo-bob" />
          <rect x="31" y="296" width="1.5" height="18" fill={mix('text', 70, 'ink')} />
          <path d="M33 296 L 44 308 L 33 308 Z" fill={mix('text', 85, 'panel')} />
        </g>
      ) : null}
    </g>
  );
}
