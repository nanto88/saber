// Role and accessible-name computation: an in-house subset of WAI-ARIA 1.2 / accname 1.2.
// Covers the accessible-name rules Saber needs, not the full accname spec.
import { deepQueryAll } from "./deep";
import { normalizeSpace } from "./tokens";

// Valid WAI-ARIA 1.2 roles (abstract roles excluded). Invalid roles such as Pixel's
// "dropdownitem" fall back to the implicit role, matching browsers and Playwright.
const VALID_ROLES = new Set(
  `alert alertdialog application article banner blockquote button caption cell checkbox code
  columnheader combobox complementary contentinfo definition deletion dialog directory document
  emphasis feed figure form generic grid gridcell group heading img insertion link list listbox
  listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter
  navigation none note option paragraph presentation progressbar radio radiogroup region row
  rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript
  superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree
  treegrid treeitem`.split(/\s+/),
);

const INPUT_ROLES: Record<string, string> = {
  button: "button",
  submit: "button",
  reset: "button",
  image: "button",
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  number: "spinbutton",
  search: "searchbox",
  email: "textbox",
  tel: "textbox",
  text: "textbox",
  url: "textbox",
  password: "textbox",
};

export function implicitRole(el: Element): string | null {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "button":
      return "button";
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : null;
    case "input": {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden") return null;
      if (el.hasAttribute("list") && INPUT_ROLES[type] === "textbox") return "combobox";
      return INPUT_ROLES[type] ?? "textbox";
    }
    case "textarea":
      return "textbox";
    case "select":
      return el.hasAttribute("multiple") || Number(el.getAttribute("size")) > 1 ? "listbox" : "combobox";
    case "option":
      return "option";
    case "img":
      return el.getAttribute("alt") === "" ? "presentation" : "img";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    case "ul":
    case "ol":
      return "list";
    case "li":
      return "listitem";
    case "table":
      return "table";
    case "tr":
      return "row";
    case "td":
      return "cell";
    case "th":
      return "columnheader";
    case "dialog":
      return "dialog";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "form":
      return "form";
    case "section":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null;
    default:
      return null;
  }
}

export function roleOf(el: Element): string | null {
  const explicit = (el.getAttribute("role") ?? "")
    .split(/\s+/)
    .find((r) => VALID_ROLES.has(r));
  return explicit ?? implicitRole(el);
}

/** Roles whose name comes from their content (accname step 2F). */
const NAME_FROM_CONTENT = new Set([
  "button", "cell", "checkbox", "columnheader", "gridcell", "heading", "link", "menuitem",
  "menuitemcheckbox", "menuitemradio", "option", "radio", "row", "rowheader", "switch", "tab",
  "tooltip", "treeitem",
]);

const FORM_FIELD = "input, textarea, select";

/** Visible text, skipping aria-hidden subtrees and hidden inputs. */
export function textOf(el: Element): string {
  let out = "";
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      out += n.textContent ?? "";
      return;
    }
    if (n.nodeType !== 1) return;
    const e = n as Element;
    if (e.getAttribute("aria-hidden") === "true" || e.tagName === "SCRIPT" || e.tagName === "STYLE") return;
    e.childNodes.forEach(walk);
  };
  walk(el);
  return normalizeSpace(out);
}

/** Text of <label for=id> or a wrapping <label>, without the control itself. */
export function labelTextOf(el: Element): string {
  if (!el.matches(FORM_FIELD)) return "";
  const doc = el.ownerDocument;
  const labels: Element[] = [];
  if (el.id) for (const l of [...deepQueryAll(doc, "label"), ...(el.getRootNode() instanceof ShadowRoot ? Array.from((el.getRootNode() as ShadowRoot).querySelectorAll("label")) : [])]) if (l.getAttribute("for") === el.id) labels.push(l);
  const wrap = el.closest("label");
  if (wrap && !labels.includes(wrap)) labels.push(wrap);
  // Pixel repeats the same text in for= and wrapping labels; keep each distinct text once.
  return normalizeSpace([...new Set(labels.map(textOf).filter(Boolean))].join(" "));
}

export function accessibleName(el: Element): string {
  const doc = el.ownerDocument;
  const by = el.getAttribute("aria-labelledby");
  if (by) {
    const t = normalizeSpace(
      by
        .split(/\s+/)
        .map((id) => doc.getElementById(id))
        .filter((x): x is HTMLElement => !!x)
        .map(textOf)
        .join(" "),
    );
    if (t) return t;
  }
  const aria = normalizeSpace(el.getAttribute("aria-label") ?? "");
  if (aria) return aria;
  if (el.matches(FORM_FIELD)) {
    const label = labelTextOf(el);
    if (label) return label;
  }
  const role = roleOf(el);
  if (role && NAME_FROM_CONTENT.has(role)) {
    const t = textOf(el);
    if (t) return t;
  }
  if (el.tagName === "IMG") {
    const alt = normalizeSpace(el.getAttribute("alt") ?? "");
    if (alt) return alt;
  }
  const title = normalizeSpace(el.getAttribute("title") ?? "");
  if (title) return title;
  return normalizeSpace(el.getAttribute("placeholder") ?? "");
}

/** Candidate pool per role, so matching does not compute roles for every node. */
export function elementsWithRole(root: ParentNode, role: string): Element[] {
  const implicit: Record<string, string> = {
    button: "button, input[type=button], input[type=submit], input[type=reset], input[type=image]",
    link: "a[href], area[href]",
    textbox: "input:not([type]), input[type=text], input[type=email], input[type=tel], input[type=url], input[type=password], textarea",
    checkbox: "input[type=checkbox]",
    radio: "input[type=radio]",
    spinbutton: "input[type=number]",
    searchbox: "input[type=search]",
    combobox: "select, input[list]",
    option: "option",
    heading: "h1, h2, h3, h4, h5, h6",
    dialog: "dialog",
    navigation: "nav",
    main: "main",
    form: "form",
    region: "section",
    table: "table",
    row: "tr",
    cell: "td",
    columnheader: "th",
    list: "ul, ol",
    listitem: "li",
  };
  const sel = [`[role~="${role}"]`, implicit[role]].filter(Boolean).join(", ");
  return deepQueryAll(root as Document | Element, sel).filter((e) => roleOf(e) === role);
}
