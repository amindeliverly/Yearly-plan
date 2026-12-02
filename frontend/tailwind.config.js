/** @type {import('tailwindcss').Config} */
// deliverly.ai admin console. Neutrals stay grey (people look at them all day);
// the brand blue is the one accent: primary action, selection, the key figure.
// Brand yellow lives only inside "moments" (charts), never on chrome.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // neutral ramp, tinted very slightly toward the brand ink
        "bg-app": "#F7F8FA",
        "bg-surface": "#FFFFFF",
        "bg-muted": "#F2F3F5",
        "bg-sidebar": "#0E141C",
        "text-primary": "#0E141C",
        "text-secondary": "#4E525E",
        "text-muted": "#6E727C",
        "border-base": "#E6E7EA",
        "border-strong": "#D3D5DA",
        // brand
        "brand-primary": "#0B59F1",
        "brand-primary-hover": "#0A4CD0",
        "brand-soft": "#EEF3FE",
        "brand-yellow": "#F2CA50",
        "brand-accent": "#F2CA50",
        // semantic, toned to sit inside the palette
        success: "#16A34A",
        "success-bg": "#EEF7F1",
        warning: "#D59A12",
        "warning-bg": "#FBF6E8",
        danger: "#DC2626",
        "danger-bg": "#FCF0F0",
        info: "#0B59F1",
        "info-bg": "#EEF3FE",
        "status-active-text": "#15803D",
        "status-pending-text": "#0B4BC9",
        "status-warning-text": "#8F5B05",
        "status-failed-text": "#B42318",
        "status-neutral-text": "#4E525E",
      },
      spacing: {
        base: "4px",
        xs: "8px",
        sm: "12px",
        md: "16px",
        lg: "24px",
        xl: "32px",
        xxl: "48px",
        "sidebar-width": "248px",
        "max-content-width": "1280px",
      },
      borderRadius: {
        DEFAULT: "6px",
        md: "6px",
        lg: "8px",
        xl: "12px",
        "2xl": "16px",
      },
      fontFamily: {
        // Brand type: Funnel Sans for the interface, Funnel Display for titles and big figures.
        // "mono" keeps its class name but uses the brand sans with tabular figures, so
        // domains and IDs stay on brand (index.css adds tabular-nums to .font-mono).
        sans: ["Funnel Sans", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["Funnel Sans", "ui-sans-serif", "system-ui", "sans-serif"],
        display: ["Funnel Display", "Funnel Sans", "ui-sans-serif", "sans-serif"],
      },
      fontSize: {
        caption: ["12px", { lineHeight: "16px", fontWeight: "400" }],
        label: ["13px", { lineHeight: "18px", letterSpacing: "0", fontWeight: "500" }],
        body: ["14px", { lineHeight: "20px", fontWeight: "400" }],
        h3: ["16px", { lineHeight: "24px", fontWeight: "500" }],
        h2: ["20px", { lineHeight: "28px", fontWeight: "500" }],
        display: ["28px", { lineHeight: "34px", fontWeight: "500" }],
      },
      maxWidth: {
        "max-content-width": "1280px",
      },
      transitionTimingFunction: {
        out: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    },
  },
  plugins: [],
};
