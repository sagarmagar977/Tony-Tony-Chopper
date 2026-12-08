import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-ibm-plex-sans)', 'IBM Plex Sans', 'system-ui', 'sans-serif'],
        mono: ['var(--font-jetbrains-mono)', 'JetBrains Mono', 'monospace'],
      },
      colors: {
        studio: {
          well: 'var(--studio-well)',
          bg: 'var(--studio-bg)',
          panel: 'var(--studio-panel)',
          raised: 'var(--studio-raised)',
          raisedHover: 'var(--studio-raised-hover)',
          border: 'var(--studio-border)',
          borderStrong: 'var(--studio-border-strong)',
          text: 'var(--studio-text)',
          secondary: 'var(--studio-secondary)',
          muted: 'var(--studio-muted)',
          accent: 'var(--studio-accent)',
          accentSoft: 'var(--studio-accent-soft)',
          positive: 'var(--studio-positive)',
          negative: 'var(--studio-negative)',
          warning: 'var(--studio-warning)',
          ctaBg: 'var(--studio-cta-bg)',
          ctaText: 'var(--studio-cta-text)',
          ctaHover: 'var(--studio-cta-hover)',
        },
      },
      transitionTimingFunction: {
        studio: 'cubic-bezier(0.23, 1, 0.32, 1)',
      },
    },
  },
  plugins: [],
};

export default config;
