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
          well: '#0f0f10',
          bg: '#141415',
          panel: '#19191b',
          raised: '#232325',
          text: '#ededed',
          secondary: '#a1a1a6',
          muted: '#85858b',
          accent: '#e5533d',
          accentSoft: 'rgba(229, 83, 61, 0.16)',
          positive: '#4cc38a',
          negative: '#e5484d',
          warning: '#d99b38',
        },
      },
      transitionTimingFunction: {
        studio: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
    },
  },
  plugins: [],
};

export default config;
