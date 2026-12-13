// Markdown links and market sources use this static method in older WebViews.
function installUrlCanParse() {
  if (typeof URL !== "function" || typeof URL.canParse === "function") return;
  const URLConstructor = URL;
  Object.defineProperty(URLConstructor, "canParse", {
    configurable: true, enumerable: true, writable: true,
    value: {
      canParse(url, base = undefined) {
        if (arguments.length === 0) throw new TypeError("URL is required");
        // Web IDL coercion can throw; only a parser failure becomes false.
        const input = `${url}`;
        const relativeTo = base === undefined ? undefined : `${base}`;
        try {
          new URLConstructor(input, relativeTo);
          return true;
        } catch {
          return false;
        }
      },
    }.canParse,
  });
}

const bootstrap = `<script>(${installUrlCanParse.toString()})();</script>`;

export function injectUrlCanParse(html) {
  return html.replace(/<head(?:\s[^>]*)?>/i, open => `${open}${bootstrap}`);
}
