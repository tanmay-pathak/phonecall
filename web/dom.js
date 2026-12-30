// Creates an element. Strings become text nodes, so nothing said on a call can turn into HTML.
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, any>} [props] `on` holds event listeners. Other names are properties, or attributes if they contain a dash or are `role`.
 * @param {...(Node | string | null | false | undefined)} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === "on") for (const [type, listener] of Object.entries(value)) el.addEventListener(type, listener);
    else if (name.includes("-") || name === "role") el.setAttribute(name, String(value));
    else /** @type {any} */ (el)[name] = value;
  }
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false).map((c) => /** @type {Node | string} */ (c)));
  return el;
}

/** Sets text only when it changed, so screen readers don't repeat it. @param {Element} el @param {string} text */
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}
