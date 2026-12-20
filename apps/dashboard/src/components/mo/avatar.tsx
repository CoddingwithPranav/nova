'use client';

import { AVATAR_HAIR_COLOURS, AVATAR_SKIN, type Avatar as AvatarSpec, type Companion, type CompanionMood } from '@homelab/shared';

function mix(token: string, percent: number, base = 'panel'): string {
  return `color-mix(in oklab, var(--color-${token}) ${percent}%, var(--color-${base}))`;
}

const BACKGROUNDS: Record<string, [string, string]> = {
  'bg-meadow': ['state-completed', 'signal'],
  'bg-night': ['category-ai', 'ink'],
  'bg-city': ['signal', 'category-network'],
  'bg-ocean': ['category-network', 'signal'],
  'bg-summit': ['state-cancelled', 'state-completed'],
};

const OUTFIT_SHAPE: Record<string, 'hoodie' | 'tee' | 'jacket' | 'blazer' | 'robe'> = {
  'outfit-hoodie': 'hoodie',
  'outfit-tee': 'tee',
  'outfit-jacket': 'jacket',
  'outfit-blazer': 'blazer',
  'outfit-robe': 'robe',
};

/**
 * The person's character, drawn in layers: background, body and outfit, head,
 * hair, eyes, accessory. Skin and hair are the one place Momentum uses literal
 * colours — they are a person's, not a theme's.
 */
export function AvatarFigure({ avatar, size = 160, level }: { avatar: AvatarSpec; size?: number; level?: number }) {
  const skin = AVATAR_SKIN[avatar.skin] ?? AVATAR_SKIN[2];
  const hair = AVATAR_HAIR_COLOURS[avatar.hairColour] ?? AVATAR_HAIR_COLOURS[0];
  const [bgA, bgB] = BACKGROUNDS[avatar.background] ?? BACKGROUNDS['bg-meadow']!;
  const outfit = OUTFIT_SHAPE[avatar.outfit] ?? 'hoodie';
  const cloth = `var(--color-${avatar.outfitTone})`;
  const clothDark = mix(avatar.outfitTone, 70, 'ink');
  const id = `av-${avatar.background}-${avatar.outfitTone}`;
  return (
    <svg viewBox="0 0 160 160" width={size} height={size} role="img" aria-label="Your character">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={mix(bgA, 45)} />
          <stop offset="1" stopColor={mix(bgB, 30, 'ink')} />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <circle cx="80" cy="80" r="78" />
        </clipPath>
      </defs>
      <circle cx="80" cy="80" r="78" fill={`url(#${id})`} />
      <g clipPath={`url(#${id}-clip)`}>
        {avatar.background === 'bg-night'
          ? [20, 44, 120, 136, 30, 100].map((cx, index) => <circle key={index} cx={cx} cy={20 + ((index * 37) % 50)} r="1.4" fill={mix('text', 90)} />)
          : null}
        {avatar.background === 'bg-city' ? [10, 34, 116, 138].map((bx, index) => <rect key={bx} x={bx} y={70 - (index % 2) * 18} width="16" height="90" fill={mix('signal', 25, 'ink')} opacity="0.6" />) : null}
        {avatar.background === 'bg-summit' ? <path d="M0 110 L 40 60 L 70 92 L 110 40 L 160 110 Z" fill={mix('state-completed', 30, 'ink')} opacity="0.7" /> : null}
        {/* Body */}
        <path d="M30 160 C 32 124, 52 110, 80 110 C 108 110, 128 124, 130 160 Z" fill={cloth} />
        {outfit === 'hoodie' ? <path d="M58 112 C 64 126, 96 126, 102 112" fill="none" stroke={clothDark} strokeWidth="4" /> : null}
        {outfit === 'jacket' ? <path d="M80 112 L 80 160" stroke={clothDark} strokeWidth="3" /> : null}
        {outfit === 'blazer' ? (
          <g>
            <path d="M68 112 L 80 140 L 92 112" fill={mix('text', 90, 'panel')} />
            <path d="M80 122 L 76 140 L 80 150 L 84 140 Z" fill={mix('state-failed', 70, 'ink')} />
            <path d="M60 114 L 78 150 M100 114 L 82 150" stroke={clothDark} strokeWidth="3" />
          </g>
        ) : null}
        {outfit === 'robe' ? <path d="M60 112 L 80 160 L 100 112" fill="none" stroke={mix('state-cancelled', 85, 'text')} strokeWidth="4" /> : null}
        {outfit === 'tee' ? <path d="M64 112 C 70 120, 90 120, 96 112" fill="none" stroke={clothDark} strokeWidth="2" /> : null}
        {/* Neck and head */}
        <rect x="72" y="96" width="16" height="18" rx="6" fill={skin} />
        <ellipse cx="80" cy="74" rx="28" ry="31" fill={skin} />
        <ellipse cx="52" cy="78" rx="5" ry="7" fill={skin} />
        <ellipse cx="108" cy="78" rx="5" ry="7" fill={skin} />
        <Hair style={avatar.hair} colour={hair} />
        <Eyes style={avatar.eyes} />
        <path d="M72 90 Q 80 96 88 90" fill="none" stroke="#6b3a2a" strokeWidth="2.2" strokeLinecap="round" />
        <ellipse cx="64" cy="86" rx="5" ry="3" fill="#e88c7d" opacity="0.35" />
        <ellipse cx="96" cy="86" rx="5" ry="3" fill="#e88c7d" opacity="0.35" />
        <Accessory id={avatar.accessory} />
      </g>
      {level ? (
        <g transform="translate(128 132)">
          <circle r="16" fill={mix('signal', 100)} stroke={mix('ink', 100)} strokeWidth="3" />
          <text textAnchor="middle" y="5" fontSize="15" fontWeight="700" fill="var(--color-ink)">
            {level}
          </text>
        </g>
      ) : null}
    </svg>
  );
}

function Hair({ style, colour }: { style: AvatarSpec['hair']; colour: string }) {
  switch (style) {
    case 'buzz':
      return <path d="M53 66 C 54 46, 106 46, 107 66 C 100 58, 60 58, 53 66 Z" fill={colour} opacity="0.85" />;
    case 'long':
      return <path d="M50 74 C 46 36, 114 36, 110 74 L 114 120 L 100 118 L 104 70 C 90 56, 70 56, 56 70 L 60 118 L 46 120 Z" fill={colour} />;
    case 'bun':
      return (
        <g fill={colour}>
          <circle cx="80" cy="36" r="13" />
          <path d="M51 70 C 50 40, 110 40, 109 70 C 98 54, 62 54, 51 70 Z" />
        </g>
      );
    case 'curly':
      return (
        <g fill={colour}>
          {[56, 66, 78, 90, 102, 60, 98].map((cx, index) => (
            <circle key={index} cx={cx} cy={index > 4 ? 60 : 50 - (index % 2) * 4} r="11" />
          ))}
        </g>
      );
    case 'wavy':
      return <path d="M50 76 C 44 40, 116 40, 110 76 C 106 64, 100 70, 96 60 C 90 70, 80 58, 74 66 C 68 58, 60 70, 56 62 C 54 70, 52 72, 50 76 Z" fill={colour} />;
    case 'ponytail':
      return (
        <g fill={colour}>
          <path d="M52 70 C 50 40, 110 40, 108 70 C 96 56, 64 56, 52 70 Z" />
          <path d="M106 58 C 124 64, 124 96, 112 108 C 116 90, 112 74, 104 66 Z" />
        </g>
      );
    case 'spiky':
      return <path d="M52 68 L 56 44 L 64 54 L 70 38 L 78 52 L 86 36 L 92 52 L 100 40 L 104 56 L 110 50 L 108 68 C 96 56, 64 56, 52 68 Z" fill={colour} />;
    default:
      return <path d="M51 70 C 50 40, 110 40, 109 70 C 104 60, 92 54, 80 56 C 68 54, 56 60, 51 70 Z" fill={colour} />;
  }
}

function Eyes({ style }: { style: AvatarSpec['eyes'] }) {
  if (style === 'smile') {
    return (
      <g fill="none" stroke="#2a1d17" strokeWidth="2.6" strokeLinecap="round">
        <path d="M64 76 Q 69 71 74 76" />
        <path d="M86 76 Q 91 71 96 76" />
      </g>
    );
  }
  if (style === 'calm') {
    return (
      <g stroke="#2a1d17" strokeWidth="2.6" strokeLinecap="round">
        <path d="M64 76 H 74" />
        <path d="M86 76 H 96" />
      </g>
    );
  }
  return (
    <g fill="#2a1d17">
      <circle cx="69" cy="76" r="3.6" />
      <circle cx="91" cy="76" r="3.6" />
      <circle cx="70.2" cy="74.8" r="1.1" fill="#fff" />
      <circle cx="92.2" cy="74.8" r="1.1" fill="#fff" />
    </g>
  );
}

function Accessory({ id }: { id: string | null }) {
  if (id === 'acc-glasses')
    return (
      <g fill="none" stroke={mix('text', 75, 'ink')} strokeWidth="2.4">
        <circle cx="69" cy="76" r="8" />
        <circle cx="91" cy="76" r="8" />
        <path d="M77 76 H 83" />
      </g>
    );
  if (id === 'acc-headphones')
    return (
      <g>
        <path d="M50 76 C 50 30, 110 30, 110 76" fill="none" stroke={mix('ink', 90)} strokeWidth="5" />
        <rect x="44" y="70" width="12" height="20" rx="5" fill={mix('signal', 90, 'ink')} />
        <rect x="104" y="70" width="12" height="20" rx="5" fill={mix('signal', 90, 'ink')} />
      </g>
    );
  if (id === 'acc-cap')
    return (
      <g fill={mix('state-failed', 75, 'ink')}>
        <path d="M50 62 C 50 36, 110 36, 110 62 Z" />
        <path d="M50 62 H 124 C 120 68, 100 66, 96 64 Z" />
      </g>
    );
  if (id === 'acc-crown')
    return (
      <g fill={mix('state-completed', 75, 'ink')}>
        {[56, 66, 76, 86, 96, 104].map((cx, index) => (
          <ellipse key={cx} cx={cx} cy={48 + (index % 2) * 2} rx="6" ry="3" transform={`rotate(${index * 14 - 36} ${cx} 48)`} />
        ))}
      </g>
    );
  if (id === 'acc-scarf') return <path d="M60 108 C 70 116, 90 116, 100 108 L 102 116 C 90 124, 70 124, 58 116 Z M90 116 L 96 136 L 88 136 Z" fill={mix('state-failed', 70, 'panel')} />;
  return null;
}

const SPECIES_TONE: Record<Companion['species'], string> = { sprout: 'state-completed', fox: 'state-cancelled', owl: 'category-publishing', cat: 'category-ai', dragon: 'category-media' };

/** The small friend beside you. Its moods are happy, cheering, calm, proud, curious or sleepy — never sad. */
export function CompanionFigure({ companion, mood = 'happy', size = 96, bob = true }: { companion: Companion; mood?: CompanionMood; size?: number; bob?: boolean }) {
  const body = mix(SPECIES_TONE[companion.species], 80, 'panel');
  const belly = mix(SPECIES_TONE[companion.species], 30, 'text');
  const dark = mix(SPECIES_TONE[companion.species], 60, 'ink');
  const eyes =
    mood === 'sleepy' || mood === 'calm' ? (
      <g stroke="var(--color-ink)" strokeWidth="2.4" strokeLinecap="round">
        <path d="M40 54 Q 44 57 48 54" fill="none" />
        <path d="M60 54 Q 64 57 68 54" fill="none" />
      </g>
    ) : mood === 'cheer' || mood === 'proud' ? (
      <g stroke="var(--color-ink)" strokeWidth="2.6" strokeLinecap="round" fill="none">
        <path d="M40 56 Q 44 50 48 56" />
        <path d="M60 56 Q 64 50 68 56" />
      </g>
    ) : (
      <g fill="var(--color-ink)">
        <circle cx="44" cy="54" r="3.4" />
        <circle cx="64" cy="54" r="3.4" />
        <circle cx="45" cy="53" r="1" fill="#fff" />
        <circle cx="65" cy="53" r="1" fill="#fff" />
      </g>
    );
  return (
    <svg viewBox="0 0 108 108" width={size} height={size} className={bob ? 'mo-bob' : undefined} role="img" aria-label={`${companion.name}, your companion, looking ${mood}`}>
      <ellipse cx="54" cy="100" rx="26" ry="4" fill="var(--color-ink)" opacity="0.25" />
      {companion.species === 'fox' ? (
        <g fill={body}>
          <path d="M30 40 L 34 16 L 46 32 Z" />
          <path d="M78 40 L 74 16 L 62 32 Z" />
          <path d="M80 80 C 100 74, 104 56, 96 46 C 98 64, 90 72, 76 74 Z" fill={dark} />
        </g>
      ) : null}
      {companion.species === 'cat' ? (
        <g fill={body}>
          <path d="M30 42 L 32 18 L 48 32 Z" />
          <path d="M78 42 L 76 18 L 60 32 Z" />
          <path d="M80 84 C 96 84, 100 66, 92 60" stroke={dark} strokeWidth="5" fill="none" strokeLinecap="round" />
        </g>
      ) : null}
      {companion.species === 'owl' ? (
        <g fill={dark}>
          <path d="M30 34 L 38 24 L 44 34 Z" />
          <path d="M78 34 L 70 24 L 64 34 Z" />
        </g>
      ) : null}
      {companion.species === 'dragon' ? (
        <g fill={dark}>
          <path d="M36 32 L 40 14 L 48 30 Z" />
          <path d="M72 32 L 68 14 L 60 30 Z" />
          <path d="M24 60 C 8 50, 10 36, 18 30 C 18 44, 24 50, 32 54 Z" />
          <path d="M84 60 C 100 50, 98 36, 90 30 C 90 44, 84 50, 76 54 Z" />
        </g>
      ) : null}
      {companion.species === 'sprout' ? (
        <g>
          <path d="M54 26 C 54 18, 54 14, 54 10" stroke={dark} strokeWidth="3" fill="none" />
          <ellipse cx="44" cy="12" rx="10" ry="5" transform="rotate(-20 44 12)" fill={mix('state-completed', 85, 'text')} />
          <ellipse cx="64" cy="12" rx="10" ry="5" transform="rotate(20 64 12)" fill={mix('state-completed', 70, 'panel')} />
        </g>
      ) : null}
      <ellipse cx="54" cy="62" rx="30" ry="34" fill={body} />
      <ellipse cx="54" cy="72" rx="18" ry="20" fill={belly} />
      {companion.species === 'owl' ? (
        <g fill={mix('text', 90, 'panel')}>
          <circle cx="44" cy="54" r="10" />
          <circle cx="64" cy="54" r="10" />
        </g>
      ) : null}
      {eyes}
      {companion.species === 'owl' ? <path d="M51 62 L 57 62 L 54 68 Z" fill={mix('state-cancelled', 85, 'text')} /> : <path d="M50 64 Q 54 68 58 64" stroke="var(--color-ink)" strokeWidth="2" fill="none" strokeLinecap="round" />}
      <ellipse cx="38" cy="64" rx="4" ry="2.5" fill={mix('state-failed', 60, 'panel')} opacity="0.5" />
      <ellipse cx="70" cy="64" rx="4" ry="2.5" fill={mix('state-failed', 60, 'panel')} opacity="0.5" />
      {mood === 'cheer' ? (
        <g stroke={body} strokeWidth="6" strokeLinecap="round">
          <path d="M26 58 L 14 40" />
          <path d="M82 58 L 94 40" />
        </g>
      ) : null}
      {mood === 'sleepy' ? (
        <text x="80" y="30" fontSize="12" fontWeight="700" fill="var(--color-text-faint)">
          z
        </text>
      ) : null}
      {companion.accessory === 'comp-bow' ? <path d="M44 30 L 54 36 L 44 42 Z M64 30 L 54 36 L 64 42 Z" fill={mix('state-failed', 80, 'text')} /> : null}
      {companion.accessory === 'comp-hat' ? <path d="M42 30 L 54 4 L 66 30 Z" fill={mix('signal', 85, 'ink')} /> : null}
      {companion.accessory === 'comp-cape' ? <path d="M30 60 C 24 80, 30 96, 40 98 L 54 84 L 68 98 C 78 96, 84 80, 78 60 Z" fill={mix('state-failed', 70, 'ink')} opacity="0.85" /> : null}
      {companion.accessory === 'comp-books' ? (
        <g>
          <rect x="70" y="84" width="22" height="6" fill={mix('signal', 80, 'ink')} />
          <rect x="72" y="78" width="18" height="6" fill={mix('state-cancelled', 80, 'ink')} />
        </g>
      ) : null}
    </svg>
  );
}
