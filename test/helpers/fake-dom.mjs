// The few DOM features the content scripts use. Not a general DOM implementation.
// Mutation records and timers are only delivered by `page.settle()` and `page.advance()`.

// "#a #b" (descendant ids) and '[id$="x"]' are the only selectors supported.
function matches(element, selector) {
    const suffix = /^\[id\$="(.*)"\]$/.exec(selector);
    if (suffix) return element.id.endsWith(suffix[1]);
    if (!/^#[\w-]+( #[\w-]+)*$/.test(selector)) throw new Error(`unsupported selector: ${selector}`);
    const ids = selector.split(" ").map((part) => part.slice(1));
    if (element.id !== ids.pop()) return false;
    for (let node = element.parent; node && ids.length; node = node.parent) {
        if (node.id === ids.at(-1)) ids.pop();
    }
    return ids.length === 0;
}

class FakeElement {
    constructor(tagName, observers, page) {
        this.page = page;
        this.tagName = tagName.toUpperCase();
        this.id = "";
        this.style = {};
        this.attributes = {};
        this.children = [];
        this.parent = null;
        this.ownText = "";
        this.listeners = [];
        this.observers = observers;
    }

    set textContent(text) {
        this.children = [];
        this.ownText = String(text);
    }

    get textContent() {
        return this.ownText + this.children.map((child) => child.textContent).join("");
    }

    // Content scripts must build their nodes with the DOM API.
    set innerHTML(html) {
        throw new Error("innerHTML is not allowed");
    }

    get parentNode() {
        return this.parent;
    }

    get firstChild() {
        return this.children[0] ?? null;
    }

    get nextElementSibling() {
        return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null;
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }

    getAttribute(name) {
        return this.attributes[name] ?? null;
    }

    insertBefore(child, reference) {
        child.remove();
        const index = reference === null ? this.children.length : this.children.indexOf(reference);
        if (index < 0) throw new Error("the reference node is not a child of this node");
        child.parent = this;
        this.children.splice(index, 0, child);
        this.childListChanged();
        return child;
    }

    appendChild(child) {
        return this.insertBefore(child, null);
    }

    // As in a browser, removing the focused element moves the focus to the body, not to where it was before.
    remove() {
        const { parent } = this;
        if (!parent) return;
        if (this.all().includes(this.page.focused)) this.page.focused = null;
        parent.children = parent.children.filter((child) => child !== this);
        this.parent = null;
        parent.childListChanged();
    }

    replaceWith(replacement) {
        this.parent.insertBefore(replacement, this);
        this.remove();
    }

    childListChanged() {
        for (const observer of this.observers) observer.record(this);
    }

    addEventListener(type, listener) {
        this.listeners.push({ type, listener });
    }

    get isConnected() {
        let node = this;
        while (node.parent) node = node.parent;
        return node === this.page.root;
    }

    // Bubbling only. `document` and `window` come after the root element.
    dispatch(type, init = {}) {
        let stopped = false;
        const event = {
            ...init,
            type,
            target: this,
            defaultPrevented: false,
            preventDefault() {
                event.defaultPrevented = true;
            },
            stopPropagation() {
                stopped = true;
            }
        };
        const path = [];
        for (let element = this; element; element = element.parent) path.push(element);
        const outside = this.isConnected ? [[null, this.page.documentListeners], [null, this.page.windowListeners]] : [];
        for (const [current, listeners] of [...path.map((element) => [element, element.listeners]), ...outside]) {
            for (const entry of [...listeners]) if (entry.type === type) entry.listener.call(current, event);
            if (stopped) break;
        }
        return event;
    }

    click() {
        this.dispatch("click");
    }

    get focusable() {
        return this.tagName === "BUTTON" || (this.tagName === "A" && Boolean(this.href)) || this.tabIndex !== undefined;
    }

    focus() {
        if (this.isConnected && this.focusable) this.page.focused = this;
    }

    // This element and all its descendants, in document order.
    all() {
        return [this, ...this.children.flatMap((child) => child.all())];
    }
}

// Follows the HTML standard for the parts below. Not modelled: inertness of the page, Tab and Esc.
class FakeDialog extends FakeElement {
    open = false;
    previouslyFocused = null;

    showModal() {
        if (this.open || !this.isConnected) throw new Error("InvalidStateError");
        this.open = true;
        this.previouslyFocused = this.page.focused;
        const inside = this.all().slice(1).filter((element) => element.focusable);
        this.page.focused = inside.find((element) => element.autofocus) ?? inside[0] ?? this;
    }

    // The focus returns at once, the event follows in a later task.
    close() {
        if (!this.open) return;
        this.open = false;
        this.page.focused = this.previouslyFocused?.isConnected ? this.previouslyFocused : null;
        this.page.queueTask(() => {
            for (const { type, listener } of this.listeners) if (type === "close") listener.call(this, { type });
        });
    }
}

// Globals of a page. `document.body` may be set to null to imitate a page that has none.
export function createFakePage(href) {
    const observers = [];
    const timers = new Map();
    const windowListeners = [];
    let now = 0;
    let lastTimerId = 0;
    let maxActiveObservers = 0;

    const activeObservers = () => observers.filter((observer) => observer.targets.size > 0);

    class MutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.targets = new Map();
            this.pending = false;
            observers.push(this);
        }

        observe(target, options) {
            if (!(target instanceof FakeElement)) throw new TypeError("observe() needs a node");
            this.targets.set(target, { ...options });
            maxActiveObservers = Math.max(maxActiveObservers, activeObservers().length);
        }

        disconnect() {
            this.targets.clear();
            this.pending = false;
        }

        record(changed) {
            for (let node = changed; node; node = node.parent) {
                const options = this.targets.get(node);
                if (options?.childList && (node === changed || options.subtree)) this.pending = true;
            }
        }
    }

    const shared = {
        root: null,
        focused: null,
        documentListeners: [],
        windowListeners,
        queueTask: (callback) => timers.set(++lastTimerId, { callback, at: now })
    };
    const createElement = (tagName) =>
        new (tagName.toLowerCase() === "dialog" ? FakeDialog : FakeElement)(tagName, observers, shared);
    const root = createElement("html");
    shared.root = root;
    const document = {
        documentElement: root,
        head: root.appendChild(createElement("head")),
        body: root.appendChild(createElement("body")),
        get activeElement() {
            return shared.focused ?? this.body;
        },
        addEventListener: (type, listener) => shared.documentListeners.push({ type, listener }),
        createElement,
        createElementNS: (namespaceURI, tagName) => Object.assign(createElement(tagName), { namespaceURI }),
        getElementById: (id) => root.all().find((element) => element.id === id) ?? null,
        querySelector: (selector) => root.all().find((element) => matches(element, selector)) ?? null,
        querySelectorAll: (selector) => root.all().filter((element) => matches(element, selector))
    };
    const window = {
        location: new URL(href),
        addEventListener: (type, listener) => windowListeners.push({ type, listener })
    };

    function deliverMutations() {
        const pending = observers.filter((observer) => observer.pending);
        for (const observer of pending) {
            observer.pending = false;
            observer.callback([], observer);
        }
        return pending.length > 0;
    }

    function runNextTimer(until) {
        const [next] = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at);
        if (!next) return false;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        timer.callback();
        return true;
    }

    // Runs everything due within `ms`. Throws when the page never becomes quiet.
    function advance(ms) {
        const until = now + ms;
        for (let steps = 0; deliverMutations() || runNextTimer(until); steps++) {
            if (steps > 100) throw new Error("the page does not settle: mutation loop");
        }
        now = until;
    }

    return {
        document,
        window,
        navigator: { userAgent: "Windows NT 10.0" },
        MutationObserver,
        setTimeout: (callback, delay = 0) => {
            timers.set(++lastTimerId, { callback, at: now + delay });
            return lastTimerId;
        },
        clearTimeout: (id) => void timers.delete(id),
        setInterval: () => {
            throw new Error("setInterval is not allowed");
        },
        advance,
        settle: () => advance(10_000),
        navigate: (url) => {
            window.location = new URL(url, window.location);
        },
        emit: (type) => {
            for (const entry of windowListeners) if (entry.type === type) entry.listener({ type });
        },
        timerCount: () => timers.size,
        activeObservers,
        maxActiveObservers: () => maxActiveObservers
    };
}
