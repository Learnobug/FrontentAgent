// ui/sidebar.js
(function () {
  if (document.getElementById("frontman-sidebar")) return;

  console.log("Frontman Loaded");

  const socket = new WebSocket("ws://localhost:3007/ai-ws");

  /* ---------------- LOAD CSS ---------------- */

  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "http://localhost:3007/ui/sidebar.css";
  document.head.appendChild(link);

  /* ---------------- LOAD HTML ---------------- */

  fetch("http://localhost:3007/ui/sidebar.html")
    .then((res) => {
      if (!res.ok) throw new Error("Failed to load HTML");
      return res.text();
    })
    .then((html) => {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = html;

      const sidebar = wrapper.firstElementChild;
      if (!sidebar) {
        console.error("Frontman: sidebar.html has no root element");
        return;
      }
      document.body.appendChild(sidebar);

      initializeSidebar();
    })
    .catch((err) => {
      console.error("Sidebar load failed:", err);
    });

  /* ---------------- MAIN LOGIC ---------------- */

  function initializeSidebar() {
    const panel = document.getElementById("frontman-sidebar");
    const header = document.getElementById("fm-header");
    const collapseBtn = document.getElementById("fm-collapse");
    const messagesDiv = document.getElementById("fm-messages");
    const input = document.getElementById("fm-input");
    const sendBtn = document.getElementById("fm-send");
    const selectBtn = document.getElementById("fm-select");
    const selectParentBtn = document.getElementById("fm-select-parent");
    const status = document.getElementById("fm-status");
    const applyBtn = document.getElementById("fm-apply");
    const rejectBtn = document.getElementById("fm-reject");
    const previewBox = document.getElementById("fm-preview");
    const previewContent = document.getElementById("fm-preview-content");
    const saveSection = document.getElementById("fm-save-section");
    const filePathInput = document.getElementById("fm-file-path");
    const convertJsxCheck = document.getElementById("fm-convert-jsx");
    const saveBtn = document.getElementById("fm-save-btn");
    const prBtn = document.getElementById("fm-pr-btn");

    let selectMode = false;
    let highlightedElement = null;
    let selectedElement = null;
    let selectedHTML = null;
    let pendingHTML = null;
    let lastAppliedChange = null;
    let isCollapsed = false;

    const SIDEBAR_WIDTH = 360;
    const COLLAPSED_WIDTH = 52;

    /* ---------- Draggable ---------- */

    function updateBodyMargin() {
      document.body.style.transition = "margin 0.2s ease";
      const left = parseInt(panel.style.left || "0", 10);
      const width = isCollapsed ? COLLAPSED_WIDTH : SIDEBAR_WIDTH;
      if (left < window.innerWidth / 2) {
        document.body.style.marginLeft = width + "px";
        document.body.style.marginRight = "0";
      } else {
        document.body.style.marginLeft = "0";
        document.body.style.marginRight = width + "px";
      }
    }

    panel.style.left = "0";
    panel.style.top = "0";
    updateBodyMargin();

    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartLeft = 0;
    let dragStartTop = 0;

    header.addEventListener("mousedown", (e) => {
      if (e.target === collapseBtn || collapseBtn.contains(e.target)) return;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      dragStartLeft = parseInt(panel.style.left || "0", 10);
      dragStartTop = parseInt(panel.style.top || "0", 10);

      const onMouseMove = (moveE) => {
        const dx = moveE.clientX - dragStartX;
        const dy = moveE.clientY - dragStartY;
        let newLeft = Math.max(0, Math.min(window.innerWidth - (isCollapsed ? COLLAPSED_WIDTH : SIDEBAR_WIDTH), dragStartLeft + dx));
        let newTop = Math.max(0, Math.min(window.innerHeight - 100, dragStartTop + dy));
        panel.style.left = newLeft + "px";
        panel.style.top = newTop + "px";
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        updateBodyMargin();
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    });

    /* ---------- Collapsible ---------- */

    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      isCollapsed = !isCollapsed;
      panel.classList.toggle("fm-collapsed", isCollapsed);
      collapseBtn.title = isCollapsed ? "Expand" : "Collapse";
      updateBodyMargin();
    });

    /* ---------- Helpers ---------- */

    function addMessage(text, type) {
      const div = document.createElement("div");
      div.classList.add("fm-message", type === "user" ? "fm-user" : "fm-ai");
      div.textContent = text;
      messagesDiv.appendChild(div);
      messagesDiv.scrollTop = messagesDiv.scrollHeight;
    }

    function highlightElement(el) {
      if (highlightedElement) {
        highlightedElement.removeAttribute("data-frontman-highlight");
      }
      highlightedElement = el;
      highlightedElement.setAttribute("data-frontman-highlight", "true");
    }

    /* ---------- Element Selection ---------- */

    document.addEventListener(
      "mouseover",
      (e) => {
        if (!selectMode || !panel) return;
        if (panel.contains(e.target)) return;
        highlightElement(e.target);
      },
      true
    );

    document.addEventListener(
      "click",
      (e) => {
        if (!selectMode || !panel) return;
        if (panel.contains(e.target)) return;

        e.preventDefault();
        e.stopPropagation();

        selectedElement = e.target;
        selectedHTML = selectedElement.outerHTML;

        status.textContent = "Element selected ✔";
        status.style.color = "#22c55e";

        selectedElement.removeAttribute("data-frontman-highlight");

        selectMode = false;
        selectBtn.textContent = "Select Element";
      },
      true
    );

    selectBtn.onclick = () => {
      selectMode = true;
      status.textContent = "Click any element on the page...";
      status.style.color = "#facc15";
      selectBtn.textContent = "Selecting...";
    };

    selectParentBtn.onclick = () => {
      if (!selectedElement) {
        addMessage("Select an element first, then use Select Parent.", "ai");
        return;
      }
      const parent = selectedElement.parentElement;
      if (!parent || parent === document.body) {
        addMessage("No parent available (already at root).", "ai");
        return;
      }
      selectedElement = parent;
      selectedHTML = parent.outerHTML;
      highlightElement(parent);
      status.textContent = "Parent selected ✔ (for layout changes)";
      status.style.color = "#22c55e";
      addMessage("Parent selected. For grid/flex changes, select the container.", "ai");
    };

    /* ---------- HTML parsing (robust AI output) ---------- */

    function parseHTML(raw) {
      let html = String(raw).trim();
      const codeBlockMatch = html.match(/```(?:html)?\s*([\s\S]*?)```/);
      if (codeBlockMatch) html = codeBlockMatch[1].trim();
      html = html.replace(/^<\?xml[^>]*\?>/i, "").trim();
      if (!html.startsWith("<")) {
        const start = html.search(/<[a-zA-Z]/);
        if (start !== -1) html = html.slice(start);
      }
      return html.trim();
    }

    /* ---------- DOM path (for re-apply) ---------- */

    function getDomPath(el) {
      const path = [];
      let node = el;
      while (node && node !== document.body) {
        const parent = node.parentElement;
        if (!parent) break;
        const idx = Array.from(parent.children).indexOf(node);
        path.unshift(idx);
        node = parent;
      }
      return path;
    }

    function getElementByPath(path) {
      let node = document.body;
      for (const idx of path) {
        if (!node || !node.children || idx >= node.children.length) return null;
        node = node.children[idx];
      }
      return node;
    }

    function findElementByContent(htmlSnippet, scope) {
      const root = scope || document.body;
      const s = htmlSnippet.trim();
      const tagMatch = s.match(/^<([a-zA-Z][a-zA-Z0-9]*)/);
      const tag = tagMatch ? tagMatch[1].toLowerCase() : null;
      if (!tag) return null;
      const classMatch = s.match(/class(?:Name)?=["']([^"']+)["']/);
      const keyClasses = (classMatch ? classMatch[1] : "").split(/\s+/).filter((c) => c.length > 2);
      const candidates = root.querySelectorAll(tag);
      for (const el of candidates) {
        const elClasses = ((el.className?.baseVal ?? el.className) ?? "").toString().split(/\s+/);
        const matches = keyClasses.filter((c) => elClasses.includes(c)).length;
        if (keyClasses.length === 0 || matches >= Math.min(2, keyClasses.length)) {
          const lenRatio = (el.outerHTML?.length || 0) / (s.length || 1);
          if (lenRatio > 0.5 && lenRatio < 2) return el;
        }
      }
      return null;
    }

    /* ---------- Send To AI ---------- */

    sendBtn.onclick = () => {
      if (!input.value.trim()) return;

      if (!selectedHTML) {
        addMessage("Select an element first.", "ai");
        return;
      }

      const userPrompt = input.value;

      const payload = `
You are an HTML assistant.
Return ONLY valid HTML for the updated element.
Do not explain anything.

User instruction:
${userPrompt}

Original element:
${selectedHTML}
`;

      addMessage(userPrompt, "user");
      socket.send(payload);

      input.value = "";
    };

    /* ---------- AI Response ---------- */

    socket.onmessage = (event) => {
      const raw = event.data;
      const parsed = parseHTML(raw);

      if (!selectedElement) {
        addMessage(raw, "ai");
        return;
      }

      pendingHTML = parsed || raw;

      previewContent.textContent = pendingHTML;
      previewBox.style.display = "block";

      addMessage("Preview ready. Apply or reject.", "ai");
    };

    /* ---------- Apply ---------- */

    function applyChange() {
      if (!selectedElement || !pendingHTML) return;

      const htmlToApply = parseHTML(pendingHTML);
      if (!htmlToApply || !htmlToApply.startsWith("<")) {
        addMessage("Invalid HTML from AI. Try rephrasing your request.", "ai");
        return;
      }

      const parent = selectedElement.parentElement;
      if (!parent) return;

      const domPath = getDomPath(selectedElement);
      const childIndex = Array.from(parent.children).indexOf(selectedElement);
      if (childIndex === -1) return;

      try {
        const temp = document.createElement("div");
        temp.innerHTML = htmlToApply;
        const newEl = temp.firstElementChild;
        if (!newEl) {
          addMessage("Could not parse HTML. Check the preview.", "ai");
          return;
        }

        newEl.setAttribute("data-frontman-applied", "true");
        selectedElement.replaceWith(newEl);

        // React reverts DOM changes. Re-apply aggressively using path + interval.
        const originalSnippet = selectedHTML;
        let reapplyCount = 0;
        const maxReapply = 120;

        const doReapply = () => {
          if (document.querySelector("[data-frontman-applied]")) return;
          if (reapplyCount >= maxReapply) return;

          let target = getElementByPath(domPath);
          if (!target && domPath.length > 1) {
            const pathParent = getElementByPath(domPath.slice(0, -1));
            const idx = domPath[domPath.length - 1];
            if (pathParent?.children?.[idx]) target = pathParent.children[idx];
          }
          if (!target) {
            const scope = domPath.length > 1 ? getElementByPath(domPath.slice(0, -1)) : null;
            target = findElementByContent(originalSnippet, scope);
          }
          if (!target) return;

          reapplyCount++;
          const reapplyTemp = document.createElement("div");
          reapplyTemp.innerHTML = htmlToApply;
          const reapplyEl = reapplyTemp.firstElementChild;
          if (reapplyEl) {
            reapplyEl.setAttribute("data-frontman-applied", "true");
            target.replaceWith(reapplyEl);
          }
        };

        const observer = new MutationObserver(doReapply);
        observer.observe(document.body, { childList: true, subtree: true });
        const interval = setInterval(doReapply, 150);
        setTimeout(() => {
          observer.disconnect();
          clearInterval(interval);
        }, 20000);

        addMessage("Changes applied ✔ (live for 20s)", "ai");

        lastAppliedChange = { originalHTML: selectedHTML, newHTML: htmlToApply };
        const pathSuggestion = suggestFilePath();
        filePathInput.value = pathSuggestion;
        saveSection.style.display = "flex";

        previewBox.style.display = "none";
        pendingHTML = null;
        selectedElement = null;
        selectedHTML = null;

        status.textContent = "No element selected";
        status.style.color = "#94a3b8";
      } catch (err) {
        addMessage("Failed to apply: " + (err.message || "unknown error"), "ai");
      }
    }

    applyBtn.onclick = applyChange;

    /* ---------- Reject ---------- */

    rejectBtn.onclick = () => {
      pendingHTML = null;
      previewBox.style.display = "none";
      addMessage("Changes rejected.", "ai");
    };

    /* ---------- Suggest file path ---------- */

    function suggestFilePath() {
      const p = window.location.pathname || "/";
      if (p === "/" || p === "") return "app/page.tsx";
      const segments = p.split("/").filter(Boolean);
      if (segments.length === 0) return "app/page.tsx";
      return "app/" + segments.join("/") + "/page.tsx";
    }

    /* ---------- Save to source ---------- */

    async function saveToSource(createPr = false) {
      if (!lastAppliedChange) {
        addMessage("No changes to save. Apply changes first.", "ai");
        return;
      }
      const filePath = filePathInput.value.trim();
      if (!filePath) {
        addMessage("Enter a file path (e.g. app/page.tsx).", "ai");
        return;
      }
      const convertToJsx = convertJsxCheck.checked;
      const endpoint = createPr ? "/api/create-pr" : "/api/apply-to-source";
      try {
        saveBtn.disabled = true;
        prBtn.disabled = true;
        const res = await fetch(`http://localhost:3007${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filePath,
            searchText: lastAppliedChange.originalHTML,
            replaceText: lastAppliedChange.newHTML,
            convertToJsx,
            title: "Frontman: Apply changes",
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          addMessage(data.error || "Save failed", "ai");
          return;
        }
        addMessage(createPr
          ? `PR created! ${data.pr || data.branch || ""}`
          : `Saved to ${data.path || filePath}`, "ai");
        if (data.committed && !data.pr) {
          addMessage(`Run: git push -u origin ${data.branch}`, "ai");
        }
        saveSection.style.display = "none";
        lastAppliedChange = null;
      } catch (err) {
        addMessage("Failed: " + (err.message || "network error"), "ai");
      } finally {
        saveBtn.disabled = false;
        prBtn.disabled = false;
      }
    }

    saveBtn.onclick = () => saveToSource(false);
    prBtn.onclick = () => saveToSource(true);
  }
})();