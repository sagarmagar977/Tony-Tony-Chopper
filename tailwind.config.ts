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
        sans: ['var(--font-inter)', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['var(--font-jetbrains-mono)', 'JetBrains Mono', 'monospace'],
      },
      colors: {
        brand: {
          navyDark: '#131e4a',
          navyMid: '#233882',
          bg: '#162456',
          surface: '#1d2f6f',
          card: '#243880',
          input: '#2b4191',
          pink: '#e9296a',
          pinkHover: '#d11d5a',
          purple: '#9b51e0',
          blueBtn: '#2563eb',
        },
      },
    },
  },
  plugins: [],
};

export default config;

