/** @type {import('tailwindcss').Config} */
export default {
  // 暗色由 style.css 的 [data-theme="dark"] 驱动，非系统媒体查询
  darkMode: ['selector', '[data-theme="dark"]'],
  content: [
    "./index.html",
    "./src/**/*.{vue,js,ts,jsx,tsx}",
  ],
  // 运行时按类型拼装的语义类不会被 content 扫描到，显式保留
  safelist: [
    'toast-success',
    'toast-warning',
    'toast-error',
    'toast-info',
    'badge-ok',
    'badge-warn',
    'badge-bad',
    'badge-info',
    'badge-muted',
    'alert-ok',
    'alert-warn',
    'alert-bad',
    'alert-info',
    'btn-primary',
    'btn-soft',
    'btn-ghost',
    'btn-danger',
    'btn-success',
  ],
  theme: {
    extend: {
      // 所有值引用 style.css 的 :root 变量，token 只有一个来源
      colors: {
        brand: {
          500: 'var(--brand-500)',
          600: 'var(--brand-600)',
          700: 'var(--brand-700)',
        },
        surface: {
          DEFAULT: 'var(--surface)',
          solid: 'var(--surface-solid)',
          soft: 'var(--surface-soft)',
          raised: 'var(--surface-raised)',
          sunken: 'var(--surface-sunken)',
        },
        ink: {
          strong: 'var(--text-strong)',
          DEFAULT: 'var(--text)',
          muted: 'var(--text-muted)',
          subtle: 'var(--text-subtle)',
        },
        ok: 'var(--ok-fg)',
        warn: 'var(--warn-fg)',
        danger: 'var(--danger-fg)',
        info: 'var(--info-fg)',
      },
      borderRadius: {
        sm: 'var(--radius-sm)',
        DEFAULT: 'var(--radius)',
        lg: 'var(--radius-lg)',
        xl: 'var(--radius-xl)',
      },
      boxShadow: {
        panel: 'var(--shadow)',
        'panel-lg': 'var(--shadow-lg)',
        brand: 'var(--shadow-brand)',
      },
      transitionDuration: {
        fast: 'var(--dur-fast)',
        DEFAULT: 'var(--dur)',
        slow: 'var(--dur-slow)',
      },
      transitionTimingFunction: {
        ui: 'var(--ease)',
      },
      minHeight: {
        touch: '44px',
      },
      minWidth: {
        touch: '44px',
      },
    },
  },
  plugins: [],
}
