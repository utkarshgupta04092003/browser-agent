// This function is serialized into an isolated world. Keep dependencies inside it.
async function pageAction(action, args) {
  const failure = (code, error) => ({ ok: false, code, error });
  const compact = (text, limit = 160) => String(text || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const visible = el => el.getClientRects().length && !el.closest("[hidden],[inert],[aria-hidden=true]") &&
    getComputedStyle(el).visibility === "visible";
  const disabled = el => el.matches(":disabled,[aria-disabled=true]");
  const role = el => el.getAttribute("role") || el.localName;
  const hasEditableText = el => el.matches("textarea,input,[contenteditable],[role=textbox]");
  const label = el => compact(el.getAttribute("aria-label") ||
    el.getAttribute("aria-labelledby")?.split(/\s+/).map(id => document.getElementById(id)?.innerText).join(" ") ||
    [...(el.labels || [])].map(item => item.innerText).join(" ") || (!hasEditableText(el) && el.innerText) ||
    el.getAttribute("alt") || el.placeholder || el.title || el.name || el.localName);
  const secret = el => el.matches("input[type=password],input[type=hidden],input[type=file]") ||
    /password|passcode|one.?time|security.?code|(?:^|\s)(?:pin|otp|cvv|cvc)(?:$|\s)|credit.?card|card.?number|social.?security|api.?key|secret|cc-|webauthn/i
      .test([el.autocomplete, el.name, el.id, label(el)].join(" "));
  const protectedPage = /\/(?:sorry|challenge)\//i.test(location.pathname) ||
    [...document.querySelectorAll('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],#challenge-form')].some(visible);
  if (protectedPage) return failure("verification_required", "Complete the browser verification yourself before continuing.");
  if (action === "check") return { ok: true };

  const displayUrl = value => {
    const url = new URL(value, location.href);
    if (url.username || url.password || (url.port === args.enginePort && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) return null;
    return ["https:", "http:"].includes(url.protocol) ? url.origin + url.pathname : null;
  };
  const controls = "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=textbox],[contenteditable=true]";
  const identity = el => JSON.stringify([role(el), label(el), el.type, el.getAttribute("href"), el.getAttribute("formaction")]);
  if (action === "read") {
    const main = [...document.querySelectorAll("main,[role=main]")].find(visible);
    const articles = main ? [] : [...document.querySelectorAll("article")].filter(visible);
    const root = main || (articles.length === 1 ? articles[0] : document.body);
    const text = [];
    let length = 0;
    if (root) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node, count = 0; count < 3500 && length < 9500 && (node = walker.nextNode()); count++) {
        const el = node.parentElement;
        if (!el || el.closest("script,style,noscript,input,textarea,[contenteditable],select,[role=textbox]") || !visible(el)) continue;
        const line = compact(node.textContent, Math.min(1000, 9500 - length));
        if (line) {
          text.push(line);
          length += line.length;
        }
      }
    }
    const prefix = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join("-");
    const snapshot = new Map();
    const entries = [];
    for (const el of document.querySelectorAll(controls)) {
      if (entries.length >= 100) break;
      if (!visible(el) || disabled(el) || secret(el)) continue;
      const ref = `${prefix}.${entries.length + 1}`;
      snapshot.set(ref, { el, identity: identity(el) });
      entries.push({ ref, role: role(el), name: label(el), href: el instanceof HTMLAnchorElement ? displayUrl(el.href) : undefined,
        expanded: el.getAttribute("aria-expanded") ?? undefined,
        checked: el.getAttribute("aria-checked") ?? (el.matches("input[type=checkbox],input[type=radio]") ? el.checked : undefined) });
    }
    globalThis.browserAgentSnapshot = { snapshot, url: location.href, previews: new Map() };
    return { ok: true, title: compact(document.title), url: displayUrl(location.href), text: text.join("\n"),
      headings: [...root?.querySelectorAll("h1,h2,h3,[role=heading]") || []].filter(visible).slice(0, 20).map(label),
      controls: entries };
  }

  const state = globalThis.browserAgentSnapshot;
  const entry = state?.snapshot.get(args.ref);
  const el = entry?.el;
  if (!el?.isConnected || state.url !== location.href || !visible(el) || disabled(el) || secret(el) ||
      entry.identity !== identity(el)) {
    return failure("stale_reference", "The control changed. Read the page again before trying another action.");
  }
  const editable = (el instanceof HTMLInputElement && ["text","search","email","tel","url","number","date","time"].includes(el.type)
    || el instanceof HTMLTextAreaElement || el.isContentEditable) && !el.readOnly;
  const isLink = el instanceof HTMLAnchorElement && el.hasAttribute("href") && !el.hasAttribute("download");
  const directLink = isLink ? displayUrl(el.href) : null;
  if (isLink && !directLink) return failure("unsupported_control", "Only HTTP and HTTPS links can be opened.");
  const textValue = String(args.text || "");
  const option = args.action_type === "select" && el instanceof HTMLSelectElement
    ? [...el.options].find(item => !item.disabled && (item.value === textValue || item.text === textValue)) : null;
  const supported = args.action_type === "click" ||
    (args.action_type === "type" && editable) || (args.action_type === "select" && option) ||
    (args.action_type === "enter" && el.form && editable);
  if (!supported) return failure("unsupported_control", "This control cannot perform the requested action.");
  if (textValue.length > 2000) return failure("unsupported_control", "Use at most 2,000 characters per form field.");
  const operation = { click: directLink ? "Open link" : "Click", type: "Fill field", select: "Select option", enter: "Submit form" }[args.action_type];
  const draft = ["type", "select"].includes(args.action_type);
  const harmless = directLink && new URL(el.href).origin === location.origin && !/[?&]|(?:delete|unsubscribe|logout|remove|purchase|confirm|submit)/i.test(new URL(el.href).pathname + new URL(el.href).search)
    || el instanceof HTMLElement && el.tagName === "SUMMARY" && args.action_type === "click";
  const requiresApproval = !harmless && (!draft || !el.form);
  const submitsForm = el.form && (args.action_type === "enter" || (args.action_type === "click" && el.type === "submit"));
  const fields = submitsForm ? [...el.form.elements].filter(field => field.name && !disabled(field)) : [];
  if (fields.some(field => field.type !== "hidden" && secret(field) && field.value)) {
    return failure("protected_form", "This form contains a protected field. Review and submit it yourself.");
  }
  const destination = directLink || (submitsForm ? displayUrl(el.getAttribute("formaction") || el.form.action) : null);
  const previewFields = fields.filter(field => !secret(field) && visible(field) && typeof field.value === "string" &&
    field.value && !["button", "reset", "submit"].includes(field.type));
  const formContext = previewFields.slice(0, 6).map(field => {
    const value = ["checkbox", "radio"].includes(field.type) ? (field.checked ? "Selected" : "Not selected") : field.value;
    return `${label(field)}: ${compact(value)}${value.length > 160 ? "…" : ""}`;
  });
  const description = [
    `${operation}: ${JSON.stringify(label(el))}`,
    `Page: ${displayUrl(location.href) || location.host}`,
    destination && `Destination: ${destination}`,
    option && `Option: ${compact(option.text)}`,
    args.action_type === "type" && requiresApproval && `Proposed text: ${compact(textValue, 240)}${textValue.length > 240 ? "… (preview truncated)" : ""}`,
    ...formContext,
    previewFields.length > 6 && "Additional fields are present. Review the form in the browser.",
    !draft && !harmless && !submitsForm && !directLink && "This activates the named control. Review the page for its effect.",
  ].filter(Boolean).join("\n");
  const formState = fields.map(field => [field.name, field.type, field.value, field.checked,
    field.multiple ? [...(field.selectedOptions || [])].map(item => item.value) : null]);
  const signature = JSON.stringify([args.action_type, textValue, description, el.getAttribute("href"),
    el.getAttribute("formaction"), el.getAttribute("formmethod"), el.form?.action, el.form?.method,
    option?.value, formState]);
  if (action === "inspect_control") {
    const token = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join("-");
    state.previews.clear();
    state.previews.set(token, { el, signature, expires: Date.now() + 120000 });
    return { ok: true, token, description, requiresApproval, control: label(el),
      kind: draft ? "draft" : harmless ? "navigation" : "action" };
  }
  const preview = state.previews.get(args.token);
  state.previews.delete(args.token);
  if (action !== "interact" || preview?.el !== el || preview.signature !== signature || preview.expires < Date.now()) {
    return failure("stale_reference", "The proposed action is no longer current. Read the page and propose it again.");
  }
  el.scrollIntoView({ block: "nearest" });
  if (args.action_type === "click") {
    if (directLink) location.assign(el.href);
    else el.click();
    return { ok: true, status: "dispatched" };
  }
  if (args.action_type === "enter") {
    el.form.requestSubmit();
    return { ok: true, status: "dispatched" };
  }
  const value = option?.value ?? textValue;
  if (el.isContentEditable) el.textContent = value;
  else Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 60));
  if (!el.isConnected || (el.isContentEditable ? el.textContent : el.value) !== value) {
    return failure("value_not_retained", "The page did not retain the new field value. Read the current page before retrying.");
  }
  return { ok: true, status: "verified_value" };
}
