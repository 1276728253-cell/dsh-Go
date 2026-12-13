// Model selection and session-panel animation use these before any user action.
// Keep copies dense without invoking an input array's iterator or species.
function installArrayCopies() {
  const methods = {
    toSorted(compareFn) {
      "use strict";
      if (compareFn !== undefined && typeof compareFn !== "function") {
        throw new TypeError("Array comparator must be callable");
      }
      if (this === null || this === undefined) throw new TypeError("Array receiver is required");
      return Array.from({ length: this.length }, (_, index) => this[index]).sort(compareFn);
    },
    toReversed() {
      "use strict";
      if (this === null || this === undefined) throw new TypeError("Array receiver is required");
      const result = Array.from({ length: this.length });
      for (let index = 0; index < result.length; index++) {
        result[index] = this[result.length - index - 1];
      }
      return result;
    },
  };
  for (const [name, value] of Object.entries(methods)) {
    if (typeof Array.prototype[name] === "function") continue;
    Object.defineProperty(Array.prototype, name, {
      configurable: true, enumerable: false, writable: true, value,
    });
  }
}

const bootstrap = `<script>(${installArrayCopies.toString()})();</script>`;

export function injectArrayCopies(html) {
  return html.replace(/<head(?:\s[^>]*)?>/i, open => `${open}${bootstrap}`);
}
