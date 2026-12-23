// Computes the declarations that apply to an element of the fake DOM, and colour contrast.
// Supports descendant selectors made of tag, *, #id, .class, [open], :hover, :focus-visible and ::backdrop.
// Anything else throws, so that a rule cannot be skipped unnoticed.

export function parseCss(css) {
    const rules = [];
    const rest = css.replace(/([^{}]+)\{([^{}]*)\}/g, (_, selectors, body) => {
        const declarations = body.split(";").filter((text) => text.trim()).map((text) => {
            const [, property, value, important] = /^\s*([a-z-]+)\s*:\s*(.+?)\s*(!important)?\s*$/s.exec(text) ?? [];
            if (!property) throw new Error(`unsupported declaration: ${text}`);
            return { property, value, important: Boolean(important) };
        });
        for (const selector of selectors.split(",")) rules.push({ selector: selector.trim(), declarations });
        return "";
    });
    if (rest.trim()) throw new Error(`unsupported CSS: ${rest.trim()}`);
    return rules;
}

function parseCompound(text) {
    const parts = text.match(/\*|::?[a-z-]+|[#.][\w-]+|\[open\]|[a-z][a-z0-9]*/gi) ?? [];
    if (parts.join("") !== text) throw new Error(`unsupported selector: ${text}`);
    return parts;
}

function matchesPart(element, part, states) {
    if (part === "*") return true;
    if (part === "::backdrop") return false;
    if (part === ":hover" || part === ":focus-visible") return states.includes(part.slice(1));
    if (part.startsWith(":")) throw new Error(`unsupported selector: ${part}`);
    if (part === "[open]") return element.open === true;
    if (part.startsWith("#")) return element.id === part.slice(1);
    if (part.startsWith(".")) return (element.className ?? "").split(" ").includes(part.slice(1));
    return element.tagName === part.toUpperCase();
}

// `states` belong to the element itself, not to its ancestors.
function matchesSelector(element, selector, states) {
    const compounds = selector.split(/\s+/).map(parseCompound);
    const fits = (node, parts, active) => parts.every((part) => matchesPart(node, part, active));
    if (!fits(element, compounds.pop(), states)) return false;
    for (let node = element.parent; node && compounds.length; node = node.parent) {
        if (fits(node, compounds.at(-1), [])) compounds.pop();
    }
    return compounds.length === 0;
}

function specificity(selector) {
    const parts = selector.split(/\s+/).flatMap(parseCompound);
    const count = (test) => parts.filter((part) => test.test(part)).length;
    return count(/^#/) * 1e6 + count(/^(\.|\[|:[^:])/) * 1e3 + count(/^([a-z]|::)/i);
}

const WIDTH_STYLE_COLOR = /^(\S+) (solid) (\S+)$/;

function expand({ property, value }) {
    if (property === "background") throw new Error("use background-color: the shorthand is not supported");
    if (property !== "border" && property !== "outline") return [[property, value]];
    const [, width, style, color] = value === "none" ? [, "0", "none", undefined] : WIDTH_STYLE_COLOR.exec(value) ?? [];
    if (!style) throw new Error(`unsupported ${property}: ${value}`);
    return [[`${property}-width`, width], [`${property}-style`, style], [`${property}-color`, color]];
}

export function computeStyle(css, element, states = []) {
    const applied = parseCss(css)
        .filter(({ selector }) => matchesSelector(element, selector, states))
        .flatMap(({ selector, declarations }) =>
            declarations.map((entry) => ({ entry, rank: specificity(selector) + (entry.important ? 1e9 : 0) }))
        )
        // The sort is stable, so later rules win over earlier ones of the same rank.
        .sort((a, b) => a.rank - b.rank);
    return Object.fromEntries(applied.flatMap(({ entry }) => expand(entry)));
}

function luminance(color) {
    const hex = /^#(?:([0-9a-f]{3})|([0-9a-f]{6}))$/i.exec(color);
    if (!hex) throw new Error(`unsupported color: ${color}`);
    const digits = hex[2] ?? [...hex[1]].map((digit) => digit + digit).join("");
    const [r, g, b] = [0, 2, 4].map((start) => {
        const channel = parseInt(digits.slice(start, start + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG 2 contrast ratio, from 1 to 21.
export function contrast(a, b) {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light + 0.05) / (dark + 0.05);
}
