import type { ReactNode } from 'react';
import { isBrandId, type BrandId } from '@homelab/shared';
import { KeyRound, Mail, Plug, Search, Sparkles, type LucideIcon } from 'lucide-react';

/**
 * The vendors' own marks, in their own colours.
 *
 * This replaces an earlier decision, and the reasoning is worth keeping rather
 * than deleting. The marks here used to be hand-drawn geometric shapes in
 * `currentColor`, chosen because brand-icon packages ship thousands of glyphs
 * to deliver a handful and because several bundle trademarked logos. The first
 * objection is answered by taking no dependency — these are inlined. The second
 * is a judgement: identifying the vendor a node actually calls is ordinary
 * identifying use, and this lab is private and self-hosted.
 *
 * Inline is also the only way to get the point of the exercise. Single-path
 * icon sets are monochrome, and monochrome is exactly what stops Gemini's mark
 * looking like Gemini — the marks below keep their own fills.
 *
 * One registry, two consumers: the automation canvas (via a tool's declared
 * `node.brand`) and the integrations panel (via a credential type's `icon`).
 * They draw from the same vocabulary on purpose, so a Kaggle credential and a
 * Kaggle node wear the same mark with nothing to keep in step.
 *
 * Not every mark here is the vendor's own artwork, and the difference is worth
 * knowing before someone "corrects" one. Gemini, ChatGPT, YouTube, Instagram,
 * Facebook, TikTok, Discord,
 * GitHub, Kaggle, Cloudflare, Google, Unsplash and RSS are the real marks. The
 * rest — Qwen, Flow, Tavily, Jina, Serper, Chromium, ffmpeg,
 * and the gateway's own — are clean marks in the vendor's colour, because a
 * badly traced logo reads as worse than an honest one and several of these
 * vendors publish no vector at all.
 *
 * A gradient needs a document-unique id, and two Gemini nodes share one
 * document — so every id is namespaced `brand-<slug>-<n>`. Reusing the id
 * across instances is safe because the stops are identical; colliding with
 * another brand's would silently repaint one of them.
 */

interface BrandMark {
  /** The vendor's name, for the accessible label. */
  title: string;
  render: () => ReactNode;
}

export const BRANDS: Record<BrandId, BrandMark> = {
  gemini: {
    title: 'Gemini',
    render: () => (
      <>
        <defs>
          <linearGradient id="brand-gemini-1" x1="0" y1="20" x2="22" y2="4">
            <stop offset="0%" stopColor="#4489F7" />
            <stop offset="52%" stopColor="#8A6FE8" />
            <stop offset="100%" stopColor="#D96570" />
          </linearGradient>
        </defs>
        <path
          fill="url(#brand-gemini-1)"
          d="M12 1c.35 3.02 1.4 5.4 3.16 7.15C16.92 9.9 19.16 10.8 22 12c-2.84 1.2-5.08 2.1-6.84 3.85C13.4 17.6 12.35 19.98 12 23c-.35-3.02-1.4-5.4-3.16-7.15C7.08 14.1 4.84 13.2 2 12c2.84-1.2 5.08-2.1 6.84-3.85C10.6 6.4 11.65 4.02 12 1Z"
        />
      </>
    ),
  },

  chatgpt: {
    title: 'ChatGPT',
    render: () => (
      <path
        fill="#0F0F0F"
        stroke="#8E8EA0"
        strokeWidth="0.4"
        d="M22.28 9.82a5.99 5.99 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a6 6 0 0 0-4.01 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .52 4.9 6.05 6.05 0 0 0 6.51 2.9A6.06 6.06 0 0 0 19.02 19.8a6 6 0 0 0 4-2.9 6.06 6.06 0 0 0-.74-7.08ZM12 20.87a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.79.79 0 0 0 .4-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.5 4.5ZM2.34 16.75a4.47 4.47 0 0 1-.53-3l.14.09 4.79 2.76a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.07l-4.8 2.77a4.5 4.5 0 0 1-6.14-1.65ZM1.09 6.87a4.48 4.48 0 0 1 2.34-1.97V10.6a.77.77 0 0 0 .39.67l5.82 3.36-2.02 1.17a.07.07 0 0 1-.07 0L2.74 13.0a4.5 4.5 0 0 1-1.65-6.14ZM18.4 10.9 12.56 7.53l2.02-1.16a.07.07 0 0 1 .07 0l4.8 2.77a4.5 4.5 0 0 1-.68 8.11v-5.7a.77.77 0 0 0-.39-.66Zm2.01-3.03-.14-.09-4.78-2.77a.78.78 0 0 0-.79 0L8.86 8.39V6.06a.07.07 0 0 1 .03-.07l4.8-2.76a4.5 4.5 0 0 1 6.68 4.66Zm-12.64 4.2-2.02-1.16a.08.08 0 0 1-.04-.06V5.28a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.79 2.76a.79.79 0 0 0-.39.68v6.73Zm1.1-2.36L11.5 8.2l2.6 1.5v3l-2.6 1.5-2.6-1.5v-3Z"
      />
    ),
  },

  copilot: {
    title: 'Microsoft Copilot',
    render: () => (
      <>
        <defs>
          <linearGradient id="brand-copilot-1" x1="3" y1="19" x2="21" y2="5">
            <stop offset="0%" stopColor="#0EA5E9" />
            <stop offset="45%" stopColor="#8B5CF6" />
            <stop offset="100%" stopColor="#EC4899" />
          </linearGradient>
        </defs>
        <path
          fill="none"
          stroke="url(#brand-copilot-1)"
          strokeWidth="2.6"
          strokeLinecap="round"
          d="M15.6 6.2H9.9a4 4 0 0 0-3.86 2.95l-1 3.7A2.1 2.1 0 0 0 7.1 15.5h1.5"
        />
        <path
          fill="none"
          stroke="url(#brand-copilot-1)"
          strokeWidth="2.6"
          strokeLinecap="round"
          d="M8.4 17.8h5.7a4 4 0 0 0 3.86-2.95l1-3.7A2.1 2.1 0 0 0 16.9 8.5h-1.5"
        />
      </>
    ),
  },

  qwen: {
    title: 'Qwen',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="#615CED" />
        <circle cx="11.6" cy="11.4" r="4.1" fill="none" stroke="#fff" strokeWidth="2.1" />
        <path stroke="#fff" strokeWidth="2.1" strokeLinecap="round" d="m14.3 14.4 3.1 3.4" />
      </>
    ),
  },

  flow: {
    title: 'Google Flow',
    render: () => (
      <>
        <defs>
          <linearGradient id="brand-flow-1" x1="2" y1="20" x2="22" y2="4">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="36%" stopColor="#9B72CB" />
            <stop offset="70%" stopColor="#D96570" />
            <stop offset="100%" stopColor="#F9AB00" />
          </linearGradient>
        </defs>
        <rect x="2.5" y="2.5" width="19" height="19" rx="5" fill="url(#brand-flow-1)" />
        <path
          fill="none"
          stroke="#fff"
          strokeWidth="2.2"
          strokeLinecap="round"
          d="M6 14.6c2 0 2.6-5.2 6-5.2s4 5.2 6 5.2"
        />
      </>
    ),
  },


  perchance: {
    title: 'Perchance',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill="#3B82F6" />
        <path
          fill="#fff"
          d="M8.2 17.6V6.4h4.3c2.6 0 4.2 1.4 4.2 3.7 0 2.3-1.6 3.8-4.2 3.8h-1.9v3.7H8.2Zm2.4-5.7h1.7c1.2 0 1.9-.6 1.9-1.7 0-1.1-.7-1.7-1.9-1.7h-1.7v3.4Z"
        />
      </>
    ),
  },

  groq: {
    title: 'Groq',
    render: () => (
      <>
        <circle cx="12" cy="12" r="10" fill="#F55036" />
        <path
          fill="#fff"
          d="M12 6.3a5.7 5.7 0 1 0 0 11.4h.9v-2.3h-.9a3.4 3.4 0 1 1 3.4-3.4v4.3a1 1 0 0 1-1.7.7l-1.3-1.3-1.6 1.6 1.3 1.3a3.3 3.3 0 0 0 5.6-2.3V12A5.7 5.7 0 0 0 12 6.3Z"
        />
      </>
    ),
  },



  cloudflare: {
    title: 'Cloudflare',
    render: () => (
      <>
        <path
          fill="#FBAD41"
          d="M18.6 8.9a4.6 4.6 0 0 1 4.3 6.2.55.55 0 0 1-.52.36h-4.3l1.04-6.56Z"
        />
        <path
          fill="#F6821F"
          d="M16.5 17.9c.3-.9.22-1.72-.2-2.32-.4-.55-1.03-.87-1.83-.9l-11.9-.16a.3.3 0 0 1-.24-.13.32.32 0 0 1-.03-.27.43.43 0 0 1 .38-.28l12.02-.16c1.42-.07 2.96-1.2 3.5-2.58l.68-1.76a.26.26 0 0 0 .02-.2 7.9 7.9 0 0 0-15.06-1.4A4.42 4.42 0 0 0 .3 15.3c.05.22.25.37.48.37h15.4a.3.3 0 0 0 .28-.2l.04-.12Z"
        />
      </>
    ),
  },

  kaggle: {
    title: 'Kaggle',
    render: () => (
      <path
        fill="#20BEFF"
        d="M14.9 22.3c-.11 0-.2-.05-.28-.16l-4.32-5.46-1.5 1.44v3.85c0 .22-.11.33-.33.33H6.14c-.22 0-.33-.11-.33-.33V1.63c0-.22.11-.33.33-.33h2.33c.22 0 .33.11.33.33v12.6l5.53-5.6c.11-.11.22-.16.33-.16h3.02c.16 0 .27.06.32.19.06.14.04.25-.06.35l-5.86 5.7 6.16 7.68c.11.14.13.27.06.38-.06.11-.16.16-.3.16h-3.1Z"
      />
    ),
  },

  youtube: {
    title: 'YouTube',
    render: () => (
      <>
        <path
          fill="#FF0000"
          d="M22.54 7.4a2.75 2.75 0 0 0-1.94-1.95C18.88 5 12 5 12 5s-6.88 0-8.6.46A2.75 2.75 0 0 0 1.46 7.4C1 9.12 1 12 1 12s0 2.88.46 4.6a2.75 2.75 0 0 0 1.94 1.94C5.12 19 12 19 12 19s6.88 0 8.6-.46a2.75 2.75 0 0 0 1.94-1.94C23 14.88 23 12 23 12s0-2.88-.46-4.6Z"
        />
        <path fill="#fff" d="M9.75 15.3V8.7L15.5 12l-5.75 3.3Z" />
      </>
    ),
  },

  instagram: {
    title: 'Instagram',
    render: () => (
      <>
        <defs>
          <radialGradient id="brand-instagram-1" cx="7" cy="23" r="26" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FEDA75" />
            <stop offset="20%" stopColor="#F58529" />
            <stop offset="45%" stopColor="#DD2A7B" />
            <stop offset="75%" stopColor="#8134AF" />
            <stop offset="100%" stopColor="#515BD4" />
          </radialGradient>
        </defs>
        <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill="url(#brand-instagram-1)" />
        <rect x="5.6" y="5.6" width="12.8" height="12.8" rx="3.8" fill="none" stroke="#fff" strokeWidth="1.7" />
        <circle cx="12" cy="12" r="3.1" fill="none" stroke="#fff" strokeWidth="1.7" />
        <circle cx="15.7" cy="8.3" r="0.95" fill="#fff" />
      </>
    ),
  },

  facebook: {
    title: 'Facebook',
    render: () => (
      <>
        <circle cx="12" cy="12" r="11" fill="#0866FF" />
        <path
          fill="#fff"
          d="M15.12 15.18l.47-3.08h-2.95v-2c0-.84.41-1.66 1.73-1.66h1.34V5.82s-1.22-.21-2.38-.21c-2.43 0-4.02 1.47-4.02 4.14v2.35H6.6v3.08h2.71V22.9a10.9 10.9 0 0 0 3.33 0v-7.72h2.48Z"
        />
      </>
    ),
  },

  tiktok: {
    title: 'TikTok',
    render: () => {
      const d =
        'M12.53.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07Z';
      // The mark is the note drawn three times — cyan and red ghosts either
      // side of a white one — which is what makes it TikTok's rather than
      // any music app's.
      return (
        <g transform="translate(1.6 1.2) scale(0.86)">
          <path fill="#25F4EE" d={d} transform="translate(-0.9 -0.7)" />
          <path fill="#FE2C55" d={d} transform="translate(0.9 0.7)" />
          <path fill="#fff" d={d} />
        </g>
      );
    },
  },

  discord: {
    title: 'Discord',
    render: () => (
      <path
        fill="#5865F2"
        d="M20.32 5.56A19.8 19.8 0 0 0 15.43 4a13.9 13.9 0 0 0-.63 1.29 18.4 18.4 0 0 0-5.6 0A13.9 13.9 0 0 0 8.56 4a19.7 19.7 0 0 0-4.9 1.56C.55 10.2-.29 14.72.13 19.18a19.9 19.9 0 0 0 6.04 3.06c.48-.66.91-1.36 1.28-2.09a12.9 12.9 0 0 1-2.02-.97l.5-.39a14.2 14.2 0 0 0 12.14 0l.5.39c-.64.38-1.32.7-2.02.97.37.73.8 1.43 1.28 2.09a19.85 19.85 0 0 0 6.04-3.06c.5-5.17-.84-9.65-3.55-13.62ZM8.02 16.44c-1.18 0-2.16-1.09-2.16-2.43 0-1.34.95-2.43 2.16-2.43 1.22 0 2.19 1.1 2.17 2.43 0 1.34-.95 2.43-2.17 2.43Zm7.96 0c-1.19 0-2.16-1.09-2.16-2.43 0-1.34.95-2.43 2.16-2.43 1.22 0 2.19 1.1 2.17 2.43 0 1.34-.95 2.43-2.17 2.43Z"
      />
    ),
  },

  github: {
    title: 'GitHub',
    render: () => (
      <path
        fill="#E6EDF3"
        d="M12 1.5A10.5 10.5 0 0 0 1.5 12c0 4.64 3.01 8.57 7.18 9.96.52.1.71-.23.71-.5v-1.76c-2.92.64-3.54-1.4-3.54-1.4-.48-1.21-1.17-1.54-1.17-1.54-.95-.65.07-.64.07-.64 1.06.08 1.61 1.09 1.61 1.09.94 1.6 2.46 1.14 3.06.87.1-.68.37-1.14.67-1.4-2.33-.27-4.78-1.17-4.78-5.2 0-1.15.41-2.09 1.08-2.82-.11-.27-.47-1.34.1-2.79 0 0 .88-.28 2.88 1.07a9.98 9.98 0 0 1 5.24 0c2-1.35 2.87-1.07 2.87-1.07.58 1.45.22 2.52.11 2.79.67.73 1.08 1.67 1.08 2.81 0 4.04-2.46 4.93-4.8 5.19.38.33.72.97.72 1.96v2.9c0 .28.19.61.72.5A10.5 10.5 0 0 0 12 1.5Z"
      />
    ),
  },

  jina: {
    title: 'Jina Reader',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="9.5" fill="#EF4444" />
        <path
          fill="#fff"
          d="M8.1 8.4a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0Zm.15 2.9h2.7v4.2c0 1.5-1 2.4-2.6 2.4H7v-1.9h1.2c.7 0 1.05-.3 1.05-.95v-3.75Zm4.5 0h2.7v6.5h-2.7v-6.5Zm1.35-4.4a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z"
        />
      </>
    ),
  },

  serper: {
    title: 'Serper',
    render: () => (
      <>
        <circle cx="10.4" cy="10.4" r="6.4" fill="none" stroke="#1A73E8" strokeWidth="2.1" />
        <path
          stroke="#1A73E8"
          strokeWidth="2.4"
          strokeLinecap="round"
          d="m15.4 15.4 4.4 4.4"
        />
        <circle cx="10.4" cy="10.4" r="2.1" fill="#1A73E8" />
      </>
    ),
  },

  tavily: {
    title: 'Tavily',
    render: () => (
      <>
        <circle cx="12" cy="12" r="9.5" fill="#1C1C3B" />
        <path
          fill="#8FE3C8"
          d="M12 5.6c1.9 2.3 2.9 4.4 2.9 6.4s-1 4.1-2.9 6.4c-1.9-2.3-2.9-4.4-2.9-6.4s1-4.1 2.9-6.4Z"
        />
        <path
          fill="#8FE3C8"
          opacity=".55"
          d="M5.6 12c2.3-1.9 4.4-2.9 6.4-2.9s4.1 1 6.4 2.9c-2.3 1.9-4.4 2.9-6.4 2.9s-4.1-1-6.4-2.9Z"
        />
      </>
    ),
  },

  pexels: {
    title: 'Pexels',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#05A081" />
        <path
          fill="#fff"
          d="M9 17.4V6.6h4.3c2.5 0 4.1 1.5 4.1 3.8 0 2.3-1.6 3.8-4.1 3.8h-1.8v3.2H9Zm2.5-5.4h1.6c1.1 0 1.8-.6 1.8-1.6s-.7-1.6-1.8-1.6h-1.6V12Z"
        />
      </>
    ),
  },

  unsplash: {
    title: 'Unsplash',
    render: () => (
      <path
        fill="#E6EDF3"
        d="M8.4 3h7.2v5.4H8.4V3Zm7.2 7.35H22V21H2V10.35h6.4V15.6h7.2v-5.25Z"
      />
    ),
  },

  maileroo: {
    title: 'Maileroo',
    render: () => (
      <>
        <rect x="2" y="5" width="20" height="14" rx="3" fill="#0F62FE" />
        <path
          fill="none"
          stroke="#fff"
          strokeWidth="1.8"
          strokeLinecap="round"
          d="m5.4 8.6 5.6 4.2c.6.45 1.4.45 2 0l5.6-4.2"
        />
      </>
    ),
  },

  rss: {
    title: 'RSS',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#F26522" />
        <circle cx="8" cy="16" r="1.9" fill="#fff" />
        <path
          fill="none"
          stroke="#fff"
          strokeWidth="2.1"
          strokeLinecap="round"
          d="M6.6 10.4a7.2 7.2 0 0 1 7.2 7.2M6.6 6.4a11.2 11.2 0 0 1 11.2 11.2"
        />
      </>
    ),
  },

  ffmpeg: {
    title: 'FFmpeg',
    render: () => (
      <>
        <rect x="2" y="4.5" width="20" height="15" rx="2.5" fill="#0B7A3B" />
        <path fill="#fff" d="M9.4 15.6V8.4l6.2 3.6-6.2 3.6Z" />
        <path fill="#fff" opacity=".45" d="M4.6 7h2v10h-2V7Z" />
      </>
    ),
  },

  chromium: {
    title: 'Chromium',
    render: () => (
      <>
        <circle cx="12" cy="12" r="9.6" fill="#5A93E8" />
        <path fill="#8AB4F8" d="M12 2.4A9.6 9.6 0 0 1 20.3 7.2H12a4.8 4.8 0 0 0-4.15 7.2L3.7 7.2A9.59 9.59 0 0 1 12 2.4Z" />
        <path fill="#3B6FC4" d="M20.3 7.2a9.6 9.6 0 0 1-8.3 14.4l4.15-7.2A4.8 4.8 0 0 0 12 7.2h8.3Z" />
        <circle cx="12" cy="12" r="4" fill="#F1F5FB" />
        <circle cx="12" cy="12" r="2.6" fill="#2E6ACF" />
      </>
    ),
  },

  kokoro: {
    // A speech waveform on a warm ground: the project has no logo of its own.
    title: 'Kokoro',
    render: () => (
      <>
        <rect x="2" y="2" width="20" height="20" rx="5" fill="#B5473C" />
        <path
          fill="none"
          stroke="#FFF1E8"
          strokeWidth="1.8"
          strokeLinecap="round"
          d="M5.5 12h1.2M8.6 9.2v5.6M11.7 6.8v10.4M14.8 8.6v6.8M17.9 10.6v2.8"
        />
      </>
    ),
  },

  'api-wrapper': {
    title: 'AI gateway',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#1F2937" />
        <circle cx="8" cy="8" r="1.7" fill="#4CC9F0" />
        <circle cx="8" cy="16" r="1.7" fill="#4CC9F0" />
        <circle cx="16.5" cy="12" r="2" fill="#4CC9F0" />
        <path
          fill="none"
          stroke="#4CC9F0"
          strokeWidth="1.5"
          strokeLinecap="round"
          d="M9.7 8.9 14.8 11.3M9.7 15.1 14.8 12.7"
        />
      </>
    ),
  },

  // Google Drive's triangle of three panels, in its own three colours: yellow
  // on the left, green on the right, blue across the bottom.
  'google-drive': {
    title: 'Google Drive',
    render: () => (
      <>
        <path fill="#FFBA00" d="M8.6 3h6.8l6.4 11.2h-6.8z" />
        <path fill="#00AC47" d="M8.6 3 2.2 14.2l3.4 5.9 6.4-11.1z" />
        <path fill="#2684FC" d="M2.2 14.2h13.8l-3.4 5.9H5.6z" />
      </>
    ),
  },

  // The standalone Antigravity app's own brand block: a hard-cornered square
  // of near-black green with an acid-lime A. Kept literal, like every mark
  // here — a brand colour is an identity and does not follow the theme.
  antigravity: {
    title: 'Google Antigravity',
    render: () => (
      <>
        <rect x="2.5" y="2.5" width="19" height="19" fill="#172019" />
        <path
          fill="none"
          stroke="#DFF463"
          strokeWidth="1.9"
          strokeLinecap="square"
          strokeLinejoin="miter"
          d="M8 17.2 12 6.8l4 10.4M9.5 13.6h5"
        />
      </>
    ),
  },
};

export function hasBrandMark(id: string | null | undefined): boolean {
  return isBrandId(id);
}

/**
 * A brand's mark, or nothing.
 *
 * Returning null rather than a placeholder is what lets the caller fall back to
 * the tool's own lucide glyph — the rule `ToolIcon` follows, for the reason it
 * gives: a typo in one manifest must not blank the canvas.
 */
export function BrandMark({
  id,
  className = 'size-4',
}: {
  id: string;
  className?: string;
}): ReactNode {
  if (!isBrandId(id)) return null;
  const mark = BRANDS[id];

  return (
    <svg viewBox="0 0 24 24" className={className} role="img" aria-label={mark.title}>
      {mark.render()}
    </svg>
  );
}

/**
 * Lucide names a credential type may use instead of a brand, for a transport
 * with no vendor to mark — SMTP is a protocol, an HTTP bearer token is nobody's
 * logo.
 */
const GENERIC: Record<string, LucideIcon> = {
  mail: Mail,
  'key-round': KeyRound,
  plug: Plug,
  search: Search,
  sparkles: Sparkles,
};

/**
 * A credential type's mark: its brand if there is one, else a generic glyph,
 * else a key. Never nothing — an unrecognised type in the integrations panel
 * still has to render a row.
 */
export function CredentialMark({ icon, className = 'size-4' }: { icon: string; className?: string }) {
  if (hasBrandMark(icon)) return <BrandMark id={icon} className={className} />;

  const Generic = GENERIC[icon] ?? KeyRound;
  return <Generic className={className} aria-hidden />;
}
