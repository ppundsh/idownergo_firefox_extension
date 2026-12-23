// Reads the subset of YAML that release.yml uses: block mappings, block sequences, single-line
// scalars (always returned as strings) and `|` block scalars. Everything else is an error, so
// that nothing in the workflow can be misread and pass a check.

const KEY = /^([A-Za-z_][\w-]*):(?: +(.*))?$/;

export function parseWorkflow(text) {
    const lines = text.split(/\r?\n/);
    let at = 0;

    const fail = (message) => {
        throw new Error(`line ${at + 1}: ${message}`);
    };
    const indentOf = (line) => line.length - line.trimStart().length;
    const isItem = (content) => content === "-" || content.startsWith("- ");

    // Moves to the next line with content. Returns its indentation, or -1 at the end.
    function next() {
        while (at < lines.length && /^\s*(#.*)?$/.test(lines[at])) at++;
        if (at === lines.length) return -1;
        if (/^ *\t/.test(lines[at])) fail("tab in the indentation");
        return indentOf(lines[at]);
    }

    function scalar(raw) {
        const quoted = /^(?:'([^']*)'|"([^"\\]*)")(?: +#.*)?$/.exec(raw);
        if (quoted) return quoted[1] ?? quoted[2];
        if (/^(?:[[\]{}&*!|>'"%@`,?]|<<|- |-$)/.test(raw)) fail(`unsupported value: ${raw}`);
        const value = raw.replace(/\s+#.*$/, "").trimEnd();
        if (/:(?: |$)/.test(value)) fail(`unsupported value: ${raw}`);
        return value;
    }

    function blockScalar(parent) {
        const body = [];
        let indent = -1;
        for (; at < lines.length; at++) {
            const line = lines[at];
            if (line.trim() === "") {
                body.push("");
                continue;
            }
            if (indentOf(line) <= parent) break;
            if (indent === -1) indent = indentOf(line);
            if (indentOf(line) < indent) fail("indentation of a block scalar");
            body.push(line.slice(indent));
        }
        return `${body.join("\n").trimEnd()}\n`;
    }

    // Value after `key:`, where `indent` is the indentation of the key.
    function valueOf(raw, indent) {
        at++;
        if (raw !== undefined && raw !== "" && !raw.startsWith("#")) {
            if (/^\|(?: +#.*)?$/.test(raw)) return blockScalar(indent);
            at--;
            const value = scalar(raw);
            at++;
            return value;
        }
        const nested = next();
        if (nested > indent) return node(nested);
        if (nested === indent && isItem(lines[at].slice(nested))) return node(nested);
        return null;
    }

    function mapping(indent) {
        const result = {};
        while (next() === indent && !isItem(lines[at].slice(indent))) {
            const match = KEY.exec(lines[at].slice(indent).trimEnd());
            if (!match) fail(`unsupported line: ${lines[at]}`);
            if (Object.hasOwn(result, match[1])) fail(`duplicate key: ${match[1]}`);
            result[match[1]] = valueOf(match[2], indent);
        }
        return result;
    }

    function sequence(indent) {
        const result = [];
        while (next() === indent && isItem(lines[at].slice(indent))) {
            const content = lines[at].slice(indent + 1);
            const inner = indent + 1 + indentOf(content);
            const item = content.trim();
            if (item === "" || isItem(item)) fail("unsupported sequence item");
            if (KEY.test(item)) {
                // Read the rest of the line as the first line of a nested mapping.
                lines[at] = " ".repeat(inner) + item;
                result.push(mapping(inner));
            } else {
                result.push(scalar(item));
                at++;
            }
        }
        return result;
    }

    function node(indent) {
        return isItem(lines[at].slice(indent)) ? sequence(indent) : mapping(indent);
    }

    if (next() !== 0) fail("the document must start at column 1");
    const result = node(0);
    if (next() !== -1) fail("unexpected indentation");
    return result;
}
