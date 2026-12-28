/* Build the preview with DOM nodes. Model output never becomes HTML. */
function renderMarkdown(container, source) {
  const document = container.ownerDocument;
  const element = (name, text) => {
    const node = document.createElement(name);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const inline = (parent, text, depth = 0) => {
    if (depth >= 5) {
      parent.append(text);
      return;
    }
    const tokens = /\x60([^\x60]+)\x60|\[([^\]]+)\]\(([^\s)]+)\)|\*\*(.+?)\*\*|__(.+?)__|\*([^*]+)\*|(?<!\w)_([^_]+)_(?!\w)/g;
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
      parent.append(text.slice(offset, match.index));
      if (match[1]) parent.append(element("code", match[1]));
      else if (match[2]) {
        let url;
        try { url = new URL(match[3]); } catch {}
        if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
          const link = element("a");
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          inline(link, match[2], depth + 1);
          parent.append(link);
        } else parent.append(match[0]);
      } else {
        const emphasis = element(match[4] || match[5] ? "strong" : "em");
        inline(emphasis, match[4] || match[5] || match[6] || match[7], depth + 1);
        parent.append(emphasis);
      }
      offset = match.index + match[0].length;
    }
    parent.append(text.slice(offset));
  };

  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = document.createDocumentFragment();
  const fence = /^\s{0,3}(\x60{3,}|~{3,}).*$/;
  const heading = /^\s{0,3}(#{1,6})\s+(.+)$/;
  const list = /^\s{0,3}(?:([-+*])|(\d{1,9})[.)])\s+(.+)$/;
  const quote = /^\s{0,3}>\s?(.*)$/;
  const rule = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
  const table = index => lines[index]?.includes("|") && lines[index + 1]?.includes("|") &&
    cells(lines[index + 1]).every(cell => /^:?-{3,}:?$/.test(cell)) &&
    cells(lines[index]).length === cells(lines[index + 1]).length;
  const startsBlock = index => [fence, heading, list, quote, rule].some(pattern => pattern.test(lines[index])) || table(index);

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const opening = line.match(fence);
    const title = line.match(heading);
    const item = line.match(list);
    if (!line.trim()) i++;
    else if (opening) {
      const code = [];
      const closing = new RegExp(`^\\s{0,3}${opening[1][0]}{${opening[1].length},}\\s*$`);
      for (i++; i < lines.length && !closing.test(lines[i]); i++) code.push(lines[i]);
      if (i < lines.length) i++;
      const pre = element("pre");
      pre.append(element("code", code.join("\n")));
      blocks.append(pre);
    } else if (title) {
      const node = element(`h${title[1].length}`);
      inline(node, title[2].replace(/\s+#+\s*$/, ""));
      blocks.append(node);
      i++;
    } else if (rule.test(line)) {
      blocks.append(element("hr"));
      i++;
    } else if (item) {
      const ordered = Boolean(item[2]);
      const node = element(ordered ? "ol" : "ul");
      if (ordered && Number(item[2]) !== 1) node.start = Number(item[2]);
      for (; i < lines.length; i++) {
        const row = lines[i].match(list);
        if (!row || Boolean(row[2]) !== ordered) break;
        const li = element("li");
        inline(li, row[3]);
        node.append(li);
      }
      blocks.append(node);
    } else if (quote.test(line)) {
      const node = element("blockquote");
      const content = [];
      for (; i < lines.length && quote.test(lines[i]); i++) content.push(lines[i].match(quote)[1]);
      inline(node, content.join(" "));
      blocks.append(node);
    } else if (table(i)) {
      const wrapper = element("div");
      wrapper.className = "markdown-table";
      const grid = element("table");
      const head = element("thead");
      const body = element("tbody");
      const width = cells(line).length;
      const alignment = cells(lines[i + 1]).map(cell =>
        cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "end") : "start");
      const addRow = (group, values, tag) => {
        const row = element("tr");
        for (let column = 0; column < width; column++) {
          const cell = element(tag);
          if (tag === "th") cell.scope = "col";
          cell.dataset.align = alignment[column];
          inline(cell, values[column] || "");
          row.append(cell);
        }
        group.append(row);
      };
      addRow(head, cells(line), "th");
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) {
        addRow(body, cells(lines[i]), "td");
      }
      grid.append(head, body);
      wrapper.append(grid);
      blocks.append(wrapper);
    } else {
      const paragraph = element("p");
      inline(paragraph, line.trim());
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(i); i++) {
        paragraph.append(element("br"));
        inline(paragraph, lines[i].trim());
      }
      blocks.append(paragraph);
    }
  }
  container.replaceChildren(blocks);
}
