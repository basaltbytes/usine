/** Returns the CSRF token of the browser session, from its `usine_csrf` cookie. */
export const csrfToken = () =>
  document.cookie
    .split("; ")
    .find((cookie) => cookie.startsWith("usine_csrf="))
    ?.slice("usine_csrf=".length) ?? "";
