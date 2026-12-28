/** The visitor asked for no movement: in the computer, or in the site's accessibility menu. */
export const quiet = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.classList.contains("a11y-stopmotion");
